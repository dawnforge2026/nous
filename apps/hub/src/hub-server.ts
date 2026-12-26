import { serve, type ServerType } from "@hono/node-server";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import { isIP, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, extname, join, normalize, posix, resolve, sep, win32 } from "node:path";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import { z } from "zod";
import {
  buildApprovalCard,
  buildSkillDraftCard,
  ChannelGateway,
  isAuthorizedOwner,
  resolveChannelRoute,
  sanitizeTakeoverUrl,
  type ArtifactBridge,
  type ChannelAdapter,
  type NonOwnerPolicyMode,
} from "@nous/channel-sdk";
import { WebhookChannelAdapter } from "@nous/channel-webhook";
import {
  ArtifactStore,
  CONTROL_OUTBOX_MAX_ATTEMPTS,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
  GuardrailError,
  HubCronScheduler,
  IdempotencyConflictError,
  isSilentNoReply,
  OUTBOX_MAX_BACKOFF_MS,
  OutboxWorker,
  redactContinuitySecrets,
  type AffectedBatchParent,
  type BotRecord,
  type ContinuityBriefGenerator,
  type NodeRecord,
  type OutboxRetryableError,
  type SessionRecord,
} from "@nous/core-engine";
import {
  assertNoSecrets,
  distillSkillDraftFromFriction,
  extractFrictionEntries,
  findSimilarSkillOrDraft,
  hasExplicitFrictionHeading,
  KnowledgeGuardError,
  KnowledgeRegistry,
  redactSecrets,
  redactUnknownPayload,
  type BotKnowledgeTarget,
} from "@nous/knowledge";
import {
  AcpPermissionPolicySchema,
  ApprovalRequestSchema,
  ApprovalResolutionSchema,
  ArtifactRefSchema,
  AskDecisionInputSchema,
  BrowserActionNameSchema,
  BrowserActionParamsSchema,
  BrowserCloseTabParamsSchema,
  BrowserFocusTabParamsSchema,
  BrowserLeaseRequestSchema,
  BrowserListProfilesParamsSchema,
  BrowserListTabsParamsSchema,
  BrowserNavigateParamsSchema,
  BrowserProfileMetaUpsertSchema,
  BrowserSsoHealthSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamClientControlSchema,
  BrowserStreamEventRpcSchema,
  BrowserTakeoverCancelInputSchema,
  BrowserTakeoverCompleteInputSchema,
  BrowserTakeoverRequestInputSchema,
  classifyToolCategory,
  DecisionAnswerInputSchema,
  DecisionDismissInputSchema,
  DelegationWakePolicySchema,
  DesktopCuaActionParamsSchema,
  DesktopCuaActionResultSchema,
  DesktopCuaAppsParamsSchema,
  DesktopCuaAppsResultSchema,
  DesktopCuaCapabilitiesParamsSchema,
  DesktopCuaCapabilitiesSchema,
  DesktopCuaFocusPolicySchema,
  DesktopCuaPointSpaceSchema,
  DesktopCuaPreflightParamsSchema,
  DesktopCuaPreflightResultSchema,
  DesktopCuaScreenshotParamsSchema,
  DesktopCuaScreenshotResultSchema,
  DesktopCuaScrollDirectionSchema,
  DesktopCuaSnapshotParamsSchema,
  DesktopCuaSnapshotResultSchema,
  DesktopCuaWindowsParamsSchema,
  DesktopCuaWindowsResultSchema,
  DraftApprovalScopeSchema,
  HostExecParamsSchema,
  KnowledgeFileWriteInputSchema,
  LifecycleManageToolInputSchema,
  LifecycleRestartRequestSchema,
  LifecycleStatusFileSchema,
  LifecycleUpgradeRequestSchema,
  McpServerConfigSchema,
  NodeCapabilitiesUpdateParamsSchema,
  NodeDoctorSyncParamsSchema,
  NodeHeartbeatParamsSchema,
  NodeRegisterParamsSchema,
  ObservatoryRangeSchema,
  OutboundResponseSchema,
  PermissionLevelSchema,
  ProjectCreateInputSchema,
  ProjectSessionCreateInputSchema,
  ProjectUpdateInputSchema,
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RepoListFilesParamsSchema,
  RepoReadFileParamsSchema,
  RollbackSessionRequestSchema,
  RpcFrameSchema,
  ScheduleWakeupInputSchema,
  SessionContextModeSchema,
  SessionEventPushSchema,
  SessionUpdateInputSchema,
  WORKSTREAM_CLOSURE_MAX_BYTES,
  WorkstreamArchiveInputSchema,
  WorkstreamCreateInputSchema,
  WorkstreamDocSlugSchema,
  WorkstreamDocUpsertInputSchema,
  WorkstreamPhaseSchema,
  WorkstreamSessionCreateInputSchema,
  WorkstreamUpdateInputSchema,
  WorktreeCreateParamsSchema,
  WorktreeListParamsSchema,
  WorktreeLiveDiffModeSchema,
  WorktreeRemoveParamsSchema,
  type AcpPermissionPolicy,
  type ApprovalRequest,
  type ArtifactRef,
  type BrowserActionParams,
  type BrowserListProfilesResult,
  type BrowserListTabsResult,
  type BrowserSsoHealth,
  type BrowserSsoStatus,
  type BrowserStreamMode,
  type BrowserTabLease,
  type BrowserTakeoverRecord,
  type CanonicalTurnEvent,
  type ChannelRouteRule,
  type CowStrategy,
  type CronJob,
  type CronScheduleMode,
  type DecisionRequestRecord,
  type DecisionStatus,
  type DelegationWakePolicy,
  type DesktopCuaActionResult,
  type DesktopCuaAppsResult,
  type DesktopCuaCapabilities,
  type DesktopCuaErrorCode,
  type DesktopCuaOperation,
  type DesktopCuaSnapshotResult,
  type DesktopCuaWindowsResult,
  type DraftApprovalScope,
  type LifecycleAction,
  type LifecycleSourceKind,
  type LifecycleStatusFile,
  type LifecycleTarget,
  type LifecycleTerminalReportStatus,
  type McpServerConfig,
  type NodeCapabilities,
  type ObservatoryRange,
  type OutboundResponse,
  type PendingLifecycleReportRecord,
  type PermissionLevel,
  type ProjectRecord,
  type ProviderCatalogEntry,
  type RepoListFilesResult,
  type RepoReadFileResult,
  type RollbackRestoreSummary,
  type RolloverChainResponse,
  type SessionContextMode,
  type SkillDraft,
  type TaskTraceResponse,
  type ToolCategory,
  type WirePriority,
  type WorkstreamArchivePreview,
  type WorkstreamDoc,
  type WorkstreamDocSummary,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
  type WorktreeLiveDiffResult,
  type WorktreeRecord,
  type WorktreeStatus,
} from "@nous/protocol";
import {
  createChallengeNonce,
  extractBearerToken,
  generateApiToken,
  parseCookieValue,
  SESSION_COOKIE_NAME,
  signSessionCookie,
  timingSafeTokenEqual,
  verifyChallengeSignature,
  verifySessionCookie,
} from "./auth.js";
import {
  assertHttpOrHttpsUrl,
  BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
  BROWSER_TAKEOVER_REQUEST_INSTRUCTION,
  buildTakeoverDeepLinkUrl,
  buildTakeoverResumePrompt,
  CreateBrowserTakeoverRestBodySchema,
  DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
  extractDoctorSyncResponse,
  MAX_BROWSER_VIEWERS_PER_PROFILE,
  mergeBrowserProfilesWithMeta,
  TakeoverStatusFilterQuerySchema,
  unwrapStreamFramePayload,
  type BrowserViewerEntry,
  type EnrichedBrowserTakeover,
  type InteractiveProfileLock,
  type PausedBrowserLeaseEntry,
} from "./browser-takeover-helpers.js";
import { ControlledToolGateway, type ControlledToolLevelDecision } from "./controlled-tools.js";
import {
  buildDesktopCuaApprovalSummary,
  classifyDesktopCuaError,
  DESKTOP_CUA_ERROR_HTTP_STATUS,
  DESKTOP_CUA_MAX_SCREENSHOT_BYTES,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  formatRedactedDesktopCuaText,
  inspectNodeUpgradeTransport,
  isLoopbackRemoteAddress,
  NodeRpcError,
  parseOptionalBooleanQuery,
  sanitizeDesktopCuaToolInput,
  scrubRawTextFromErrorMessage,
  type DesktopCuaMaterializedScreenshot,
  type NodeTransportSecurityInfo,
} from "./desktop-cua-helpers.js";
import { WebBundleLimitError, WebBundleRegistry } from "./web-bundle.js";

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

export function normalizeRemotePath(platform: string, p: string): string {
  const trimmed = p.trim();
  if (!trimmed) return "";
  if (platform === "win32") {
    const norm = win32.normalize(trimmed.replaceAll("/", "\\"));
    if (/^[a-zA-Z]:\\$/.test(norm)) return norm;
    const stripped = norm.replace(/\\+$/, "");
    return stripped || "\\";
  }
  const norm = posix.normalize(trimmed);
  if (norm === "/") return "/";
  const stripped = norm.replace(/\/+$/, "");
  return stripped || "/";
}

function dirnameRemotePath(platform: string, p: string): string {
  const norm = normalizeRemotePath(platform, p);
  const sepChar = platform === "win32" ? "\\" : "/";
  if (platform === "win32" && /^[a-zA-Z]:\\$/.test(norm)) return norm;
  const idx = norm.lastIndexOf(sepChar);
  if (idx <= 0) return platform === "win32" ? norm : "/";
  if (platform === "win32" && idx === 2 && /^[a-zA-Z]:\\/.test(norm)) {
    return `${norm.slice(0, 2)}\\`;
  }
  return norm.slice(0, idx);
}

function joinRemotePath(platform: string, ...parts: string[]): string {
  const sepChar = platform === "win32" ? "\\" : "/";
  return parts
    .map((part, idx) => {
      const p = platform === "win32" ? part.replaceAll("/", "\\") : part.replaceAll("\\", "/");
      if (idx === 0) return p.replace(/[\\/]+$/, "");
      return p.replace(/^[\\/]+|[\\/]+$/g, "");
    })
    .filter((p) => p.length > 0)
    .join(sepChar);
}

export function hasGitPathSegment(p: string): boolean {
  return p
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((seg) => seg.toLowerCase() === ".git");
}

export function isUnderRemoteRoot(platform: string, candidate: string, roots: string[]): boolean {
  if (!candidate || candidate.includes("\0")) return false;
  if (roots.length === 0) return true;
  const normCand = normalizeRemotePath(platform, candidate);
  if (!normCand) return false;
  const cmpCand = platform === "win32" ? normCand.toLowerCase() : normCand;
  return roots.some((root) => {
    if (!root || root.includes("\0")) return false;
    const normRoot = normalizeRemotePath(platform, root);
    if (!normRoot) return false;
    const cmpRoot = platform === "win32" ? normRoot.toLowerCase() : normRoot;
    if (platform === "win32") {
      if (cmpRoot.endsWith("\\")) {
        return cmpCand === cmpRoot || cmpCand.startsWith(cmpRoot);
      }
      return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}\\`);
    }
    if (cmpRoot === "/") {
      return cmpCand.startsWith("/");
    }
    return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}/`);
  });
}

function slugifyBranchSegment(input: string): string {
  const clean = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return clean || `wt-${Date.now().toString(36)}`;
}

function extractFirstNonHeadingParagraph(markdown: string, maxChars = 240): string | null {
  const trimmed = markdown.trim();
  if (!trimmed) return null;
  let body = trimmed;
  if (body.startsWith("---")) {
    const endFm = body.indexOf("\n---", 3);
    if (endFm > 0) {
      body = body.slice(endFm + 4).trim();
    }
  }
  const lines = body.split(/\r?\n/);
  const para: string[] = [];
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (para.length > 0) break;
      continue;
    }
    if (para.length === 0 && (/^#{1,6}\s/.test(line) || /^[-*_]{3,}$/.test(line))) {
      continue;
    }
    if (para.length > 0 && /^#{1,6}\s/.test(line)) {
      break;
    }
    para.push(line);
  }
  const joined = para.join(" ").replace(/\s+/g, " ").trim();
  if (!joined) return null;
  if (joined.length <= maxChars) return joined;
  return `${joined.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function extractMinimalBriefExcerpt(briefMd: string, maxChars = 600): string {
  const trimmed = briefMd.trim();
  if (!trimmed) return "";
  const paragraphs = trimmed.split(/\r?\n\s*\r?\n/).map((p) => p.trim()).filter(Boolean);
  if (paragraphs.length === 0) return "";
  let excerpt = paragraphs[0]!;
  // If first block is purely a Markdown heading, include the following paragraph too
  if (/^#{1,6}\s/.test(excerpt) && !excerpt.includes("\n") && paragraphs.length > 1) {
    excerpt = `${excerpt}\n\n${paragraphs[1]!}`;
  }
  if (excerpt.length <= maxChars) return excerpt;
  return `${excerpt.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`;
}

function truncateToUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf-8") <= maxBytes) return text;
  const suffix = "\n…(truncated)";
  const suffixBytes = Buffer.byteLength(suffix, "utf-8");
  const budget = Math.max(0, maxBytes - suffixBytes);
  let out = "";
  let used = 0;
  for (const ch of text) {
    const b = Buffer.byteLength(ch, "utf-8");
    if (used + b > budget) break;
    out += ch;
    used += b;
  }
  return `${out.trimEnd()}${suffix}`;
}

function parseWorkstreamStatusFilter(raw: string | undefined): "active" | "archived" | "all" | null {
  if (!raw || !raw.trim()) return "all";
  const norm = raw.trim().toLowerCase();
  if (norm === "active" || norm === "archived" || norm === "all") return norm;
  return null;
}

export type EnrichedSkillDraft = SkillDraft & {
  sourceBotId: string | null;
  sourceBotName: string | null;
  sourceBotSlug: string | null;
};

interface DelegatedTaskInput {
  targetBot: string;
  prompt: string;
  cwd?: string;
  nodeId?: string;
  entityKey?: string;
  targetSessionId?: string;
  workstreamId?: string;
  stageTag?: string;
  contextMode?: SessionContextMode;
  projectId?: string;
  worktreeMode?: "new_worktree" | "existing_worktree" | "main_checkout";
  createWorktree?: boolean;
  worktreeId?: string;
  branch?: string;
  baseRef?: string;
  worktreePath?: string;
  useSandbox?: boolean;
}

const MAX_ARTIFACT_UPLOAD_BYTES = 50 * 1024 * 1024;
const UI_WS_PING_INTERVAL_MS = 30_000;
const UI_WS_MAX_BUFFERED_BYTES = 1_048_576;
const INLINE_SAFE_ARTIFACT_MIMES = new Set([
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
]);

function normalizeMimeBase(mimeType: string): string {
  return mimeType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function sanitizeDownloadFilename(raw: string | undefined, fallback: string): string {
  const base = (raw ?? "")
    .replace(/[\r\n\0]/g, "")
    .replace(/["\\/;]/g, "_")
    .replace(/[^\x20-\x7e]/g, "_")
    .trim()
    .slice(0, 128);
  return base || fallback;
}

function assertValidGitRefArg(ref: string, label = "git ref"): string {
  if (typeof ref !== "string") {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: expected a string`);
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: must not be empty`);
  }
  if (ref !== trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label}: must not contain whitespace, newlines, or control characters`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label} "${trimmed}": must not start with "-"`);
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock")
  ) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label} "${trimmed}": contains disallowed ref syntax or traversal pattern`,
    );
  }
  return trimmed;
}

function sha256Utf8(text: string): string {
  return createHash("sha256").update(text, "utf-8").digest("hex");
}

export function isWildcardBindHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "0.0.0.0" || h === "::" || h === "[::]";
}

export function isLoopbackBindHost(host: string): boolean {
  const h = host.trim().toLowerCase();
  return h === "127.0.0.1" || h === "localhost" || h === "::1" || h === "[::1]";
}

/**
 * Deterministic pre-dispatch connection error thrown when a target node is not connected.
 * Tagged `outboxRetryable = true` so `OutboxWorker` can briefly retry `node.run_turn`,
 * `node.cancel`, and `policy.approval_resolve` across transient reconnect windows without
 * ever replaying ambiguous post-dispatch failures.
 */
export class NodeNotConnectedError extends Error implements OutboxRetryableError {
  public readonly outboxRetryable = true;

  constructor(
    public readonly nodeId: string,
    public readonly outboxMaxAttempts = 3,
    public readonly outboxMaxBackoffMs = OUTBOX_MAX_BACKOFF_MS,
  ) {
    super(`Node ${nodeId} is not connected`);
    this.name = "NodeNotConnectedError";
  }
}

export interface HubServerOptions {
  host?: string;
  port?: number;
  /** Explicit reachable base URL advertised to remote nodes, MCP endpoints, and artifact links (e.g. http://192.168.1.10:8787). */
  publicBaseUrl?: string;
  dbPath: string;
  artifactDir?: string;
  knowledgeDir?: string;
  /** Optional read-only external skill directories mounted into KnowledgeRegistry. */
  externalSkillDirs?: string[];
  /** Optional directory containing built `apps/web/dist` PWA static bundle. */
  webDistDir?: string;
  hmacSecret?: string;
  /** Hub control-plane API Bearer token (defaults to NOUS_API_TOKEN or auto-generated secret). */
  apiToken?: string;
  /** Additional trusted browser Origins allowed by strict CORS & WebSocket checks. */
  allowedOrigins?: string[];
  /** Trusted node public keys (nodeId -> PEM). If allowAutoEnroll=true, new nodes enroll on first signed handshake. */
  trustedNodeKeys?: Record<string, string>;
  allowAutoEnroll?: boolean;
  /** Require an enrollment token (`NOUS_API_TOKEN` or minted enroll token) for unknown nodes. Defaults to true when Hub binds non-loopback. */
  requireNodeEnrollToken?: boolean;
  outboxPollMs?: number;
  outboxBaseRetryDelayMs?: number;
  /** TTL after which an orphaned `inflight` turn on an offline node is reaped to `failed`. Default 5 minutes. */
  staleInflightTurnTtlMs?: number;
  nonOwnerMode?: NonOwnerPolicyMode;
  defaultBotId?: string;
  /** Declarative multi-channel routing rules (`channelId`, `conversationKey`, `mentionPattern` -> `botId`). */
  channelRoutes?: ChannelRouteRule[];
  /** Per-channel-instance default Bot mappings (`channelId` -> bot ID, name, or slug). */
  channelDefaultBots?: Record<string, string>;
  defaultCwd?: string;
  defaultUseSandbox?: boolean;
  approvalTimeoutMs?: number;
  cronTickMs?: number;
  /** Optional static Hub-level MCP servers injected into turns (never shadows `nous-hub`). */
  mcpServers?: McpServerConfig[];
  /** Interval for Hub -> Node WS ping frames to detect silent/half-open connections. Default 15_000ms (0 disables). */
  nodePingIntervalMs?: number;
  /** Consecutive missed pongs before Hub evicts a silent node socket. Default 2. */
  nodeMaxMissedPongs?: number;
  /** TTL after which an unresponsive online node is marked offline. Default 45_000ms. */
  nodeHeartbeatTimeoutMs?: number;
  /** Interval for Hub -> UI WS ping/pong heartbeat frames. Default 30_000ms (0 disables). */
  uiPingIntervalMs?: number;
  /** Max allowed upload size in bytes for `POST /api/v1/artifacts`. Default 50 MiB. */
  maxArtifactUploadBytes?: number;
  /** Optional override URL for `GET /api/v1/updates/latest` (defaults to GitHub Releases `latest.json`). */
  updateManifestUrl?: string;
  /** Optional DNS lookup resolver for `/api/v1/updates/latest` SSRF validation (defaults to `dns.promises.lookup`). */
  updateDnsLookup?: (hostname: string) => Promise<Array<{ address: string; family?: number }>>;
  /** Optional fetch implementation for `/api/v1/updates/latest` (defaults to global `fetch`). */
  updateFetch?: typeof fetch;
  /** Optional timeout (ms) for read-only coordinator closure synthesis turns. Default 25_000ms. */
  closureSynthesisTimeoutMs?: number;
  /** Optional custom async workstream closure synthesizer for `mode: "bot"` (primarily for deterministic testing). */
  generateWorkstreamClosureSummary?: (ctx: {
    workstream: WorkstreamRecord;
    coordinatorBot: BotRecord;
    deterministicSummary: string;
    prompt: string;
  }) => Promise<string | null>;
  /** Optional async Fast-Tier Continuity Brief generator invoked outside SQLite tx before rollover. */
  generateContinuityBrief?: ContinuityBriefGenerator;
  /** Optional timeout (ms) for async Fast-Tier Continuity Brief generator before deterministic fallback. Default 8_000ms. */
  continuityBriefTimeoutMs?: number;
  /** Interval (ms) for periodic ArtifactStore.pruneExpired() sweep. Default 10 minutes (0 disables periodic timer). */
  artifactPruneIntervalMs?: number;
  /** Interval (ms) for periodic idle browser lease sweep. Default 60s (0 disables periodic timer). */
  browserLeaseSweepIntervalMs?: number;
  /** Idle TTL (ms) after which inactive browser leases without an active stream are reclaimed. Default 30 minutes. */
  browserLeaseIdleTtlMs?: number;
  /** Inactivity TTL (ms) after which an interactive browser profile lock auto-releases. Default 10 minutes. */
  interactiveProfileLockTtlMs?: number;
  /** Explicitly allow Desktop CUA (`computer.*`) RPCs over non-loopback cleartext `ws://` connections. Default false. */
  allowInsecureDesktopCuaTransport?: boolean;
  /** Optional profile name for lifecycle status/reports (defaults to NOUS_PROFILE or "default"). */
  profileName?: string;
  /** Optional profile logs directory for reading detached runner status JSON files (`lifecycle-<id>.status.json`). */
  profileLogsDir?: string;
  /** Override reported Hub version (defaults to HUB_VERSION; useful for deterministic lifecycle tests). */
  hubVersion?: string;
  /** Grace window (ms) after Hub start before scanning & resuming `pending_lifecycle_reports`. Default 6_000ms (0 disables timer). */
  lifecycleResumeDelayMs?: number;
  /** Detached lifecycle runner launcher injected by CLI runtime (or mocked in tests). */
  lifecycleLauncher?: HubLifecycleLauncher;
}

export interface HubLifecycleLaunchRequest {
  operationId: string;
  action: LifecycleAction;
  profile: string;
  target: LifecycleTarget;
  sourceKind: LifecycleSourceKind;
  fromVersion: string;
  targetRef: string;
  fromRelease?: string;
  fromLocal?: string;
  releaseBaseUrl?: string;
  installDir?: string;
  healthTimeoutSec: number;
  noRollback: boolean;
  detached: boolean;
  reportSessionId?: string | null;
  reportBotId?: string | null;
  hubBaseUrl: string;
}

export interface HubLifecycleLaunchResult {
  detached: boolean;
  runnerPid?: number;
  strategy?: string;
  logPath?: string;
  statusPath?: string;
  unitName?: string;
  taskName?: string;
}

export type HubLifecycleLauncher = (
  req: HubLifecycleLaunchRequest,
) => Promise<HubLifecycleLaunchResult>;

export const MAX_LEASES_PER_SESSION = 5;
export {
  classifyDesktopCuaError,
  DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
  DESKTOP_CUA_ERROR_HTTP_STATUS,
  DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS,
  DesktopCuaHubError,
  extractDesktopCuaErrorCode,
  inspectNodeUpgradeTransport,
  isLoopbackRemoteAddress,
  MAX_BROWSER_VIEWERS_PER_PROFILE,
  NodeRpcError,
  type DesktopCuaMaterializedScreenshot,
  type EnrichedBrowserTakeover,
  type InteractiveProfileLock,
  type NodeTransportSecurityInfo,
};
const DEFAULT_ARTIFACT_PRUNE_INTERVAL_MS = 10 * 60_000;
const DEFAULT_BROWSER_LEASE_SWEEP_INTERVAL_MS = 60_000;
const DEFAULT_BROWSER_LEASE_IDLE_TTL_MS = 30 * 60_000;
const BROWSER_SCREENSHOT_ARTIFACT_TTL_MS = 86_400_000;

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

  public touch(leaseId: string, patch?: { url?: string; now?: number }): TrackedBrowserLease | undefined {
    const lease = this.leases.get(leaseId);
    if (!lease) return undefined;
    lease.lastUsedAt = patch?.now ?? Date.now();
    if (patch?.url !== undefined) {
      lease.url = patch.url;
    }
    return lease;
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

interface ConnectedNode {
  nodeId: string;
  ws: WebSocket;
  remoteAddress?: string;
  isSecureTransport: boolean;
  controlQueue: string[];
  normalQueue: string[];
  streamQueue: string[];
  flushing: boolean;
  missedPongs: number;
  lastSeenAt: number;
  lastPingSentAt: number;
}

interface PendingRpc {
  nodeId: string;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

interface NodeEnrollTokenRecord {
  expiresAt: number;
  maxUses: number;
  uses: number;
  note?: string;
}

interface CachedLatestUpdate {
  version: string;
  notes?: string;
  pub_date?: string;
  platforms?: Record<string, unknown>;
  releaseUrl: string;
  fetchedAt: number;
}

export const HUB_VERSION = "0.7.5";

const DEFAULT_UPDATE_MANIFEST_URL =
  "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json";
const DEFAULT_RELEASE_PAGE_URL = "https://github.com/dawnforge2026/nous/releases/latest";
const UPDATE_CACHE_TTL_MS = 10 * 60_000;
const UPDATE_CACHE_MAX_ENTRIES = 16;
const UPDATE_MAX_REDIRECTS = 3;

const SubmitTurnRequestSchema = z.object({
  userPrompt: z.string().trim().min(1, "userPrompt must be a non-empty string"),
  cwd: z.string().trim().min(1).optional(),
  systemPrompt: z.string().optional(),
  systemContextUpdate: z.string().optional(),
  allowNewRootOnBudgetExceeded: z.boolean().optional(),
  permissionLevel: PermissionLevelSchema.optional(),
  acpPermissionPolicy: AcpPermissionPolicySchema.optional(),
  artifacts: z.array(z.unknown()).optional(),
  mcpServers: z.array(McpServerConfigSchema).optional(),
  useSandbox: z.boolean().optional(),
});

const WorkstreamBindSessionBodySchema = z.object({
  sessionId: z.string().trim().min(1, "sessionId is required"),
  includeSubtree: z.boolean().optional(),
});

const DismissFailedJobsBodySchema = z.object({
  jobIds: z.array(z.string().trim().min(1)).optional(),
});

function isPathPlatformCompatible(platform: string, candidate: string): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return false;
  if (platform === "win32") {
    // Reject obvious POSIX absolute paths (e.g. /Users/foo or /home/foo) sent to a Windows node
    if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
      return false;
    }
    return true;
  }
  // Reject obvious Windows drive-letter or UNC paths sent to a POSIX node
  if (/^[a-zA-Z]:[\\/]/.test(trimmed) || trimmed.startsWith("\\\\")) {
    return false;
  }
  return true;
}

function assertSafeGitRef(ref: string, label = "git ref"): string {
  if (typeof ref !== "string") {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: expected a string`);
  }
  const trimmed = ref.trim();
  if (!trimmed) {
    throw new GuardrailError("INVALID_GIT_REF", `Invalid ${label}: must not be empty`);
  }
  if (ref !== trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed)) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label}: must not contain whitespace, newlines, or control characters`,
    );
  }
  if (trimmed.startsWith("-")) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label} "${trimmed}": must not start with "-"`,
    );
  }
  if (
    trimmed.includes("..") ||
    trimmed.includes(":") ||
    trimmed.includes("\\") ||
    trimmed.includes("@{") ||
    trimmed.includes("//") ||
    trimmed.startsWith("/") ||
    trimmed.endsWith("/") ||
    trimmed.endsWith(".lock")
  ) {
    throw new GuardrailError(
      "INVALID_GIT_REF",
      `Invalid ${label} "${trimmed}": contains disallowed ref syntax or traversal pattern`,
    );
  }
  return trimmed;
}

function classifyNodeFsRpcError(
  err: unknown,
  opts?: { notFoundCode?: string },
): { status: 400 | 403 | 404 | 503; body: { error: string; message: string } } | null {
  if (err instanceof NodeNotConnectedError) {
    return { status: 503, body: { error: "NODE_OFFLINE", message: err.message } };
  }
  if (err instanceof GuardrailError) {
    const status: 400 | 403 | 404 | 503 =
      err.code === "NODE_OFFLINE"
        ? 503
        : err.code === "SENSITIVE_FILE_BLOCKED"
          ? 403
          : err.code.endsWith("_NOT_FOUND")
            ? 404
            : 400;
    return { status, body: { error: err.code, message: err.message } };
  }
  if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
    return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } };
  }
  if (err instanceof Error) {
    const msg = err.message;
    const errCode = (err as { code?: unknown }).code;
    if (errCode === "SENSITIVE_FILE_BLOCKED" || /\bSENSITIVE_FILE_BLOCKED\b/i.test(msg)) {
      return { status: 403, body: { error: "SENSITIVE_FILE_BLOCKED", message: msg } };
    }
    if (
      /invalid\s+(?:baseRef|fromRef|toRef|git\s+ref|refName|branch|reference)|unknown\s+revision|bad\s+revision|ambiguous\s+argument|not\s+a\s+valid\s+object\s+name|not\s+a\s+tree\s+object/i.test(
        msg,
      )
    ) {
      return { status: 400, body: { error: "INVALID_GIT_REF", message: msg } };
    }
    if (/outside\s+allowed\s*roots|allowedRoots|PATH_OUTSIDE_ALLOWED_ROOTS/i.test(msg)) {
      return { status: 400, body: { error: "PATH_OUTSIDE_ALLOWED_ROOTS", message: msg } };
    }
    if (
      /path\s+escape|escapes\s+.*root|traversal|\.\.\s*segment|absolute\s+path|invalid\s+(?:rel)?path|\.git\b.*(?:denied|forbidden|blocked|not allowed)|symlink.*(?:escape|outside|dangling)/i.test(
        msg,
      )
    ) {
      return { status: 400, body: { error: "INVALID_PATH", message: msg } };
    }
    if (
      /\bENOENT\b|no such file or directory|does not exist|not exist|not a git repository|not a directory|\bENOTDIR\b|\bEISDIR\b|cannot change to|path not found|not a regular file/i.test(
        msg,
      )
    ) {
      return {
        status: 400,
        body: { error: opts?.notFoundCode ?? "INVALID_WORKTREE_PATH", message: msg },
      };
    }
  }
  return null;
}

const BROWSER_TIMEOUT_RE =
  /\bRPC timeout\b|\btimed\s*out\b|\btimeout\b(?:\s+\d+\s*ms|\s+exceeded|\s+expired|\s+waiting|\s+error|\s*\()|\bTimeoutError\b|\bETIMEDOUT\b|\bERR_TIMED_OUT\b/i;

const BROWSER_TRANSPORT_FAILURE_RE =
  /\b(?:binary\s+not\s+found|failed\s+to\s+launch|cannot\s+connect|ECONNREFUSED|ECONNRESET|socket\s+hang\s+up|stream\s+failed|daemon\b[^.\n]*(?:failed|not\s+running|crashed|closed))\b/i;

const BROWSER_ACTION_FAILURE_RE =
  /^agent-browser\s+failed\b|\b(?:element\s+not\s+found|no\s+element\s+(?:found|matches)|selector\b[^.\n]*(?:not\s+found|invalid|failed|matched)|invalid\s+selector|strict\s+mode\s+violation|element\s+is\s+not\s+(?:visible|interactable|editable|enabled|attached)|not\s+(?:visible|interactable|editable|attached)|unknown\s+ref|ref\s+@?\w+\s+not\s+found|browser\.action\b|browser\s+text\s+input\s+failed|unsupported\s+browser\s+action)\b/i;

function classifyBrowserRpcError(
  err: unknown,
): { status: 400 | 403 | 404 | 422 | 502 | 503 | 504; body: { error: string; message: string } } | null {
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
    if (/\bUPLOAD_REQUIRES_ALLOWED_ROOTS\b/.test(msg)) {
      return { status: 403, body: { error: "UPLOAD_REQUIRES_ALLOWED_ROOTS", message: safeMsg } };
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

const STALE_BROWSER_LEASE_RE = /\bBROWSER_LEASE_NOT_FOUND\b|Unknown(?: or released)? browser(?: tab)? lease/i;

function unwrapAcquiredBrowserLease(raw: unknown): BrowserTabLease | null {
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

function sanitizeApprovalRequestForPersistence(req: ApprovalRequest): ApprovalRequest {
  const sanitizedRawInput =
    req.rawInput !== undefined
      ? redactUnknownPayload(sanitizeDesktopCuaToolInput(req.toolName, req.rawInput))
      : undefined;
  return {
    ...req,
    summary: redactSecrets(req.summary),
    ...(typeof req.commandPreview === "string"
      ? { commandPreview: redactSecrets(req.commandPreview) }
      : {}),
    ...(typeof req.matchedSnippet === "string"
      ? { matchedSnippet: redactSecrets(req.matchedSnippet) }
      : {}),
    ...(sanitizedRawInput !== undefined ? { rawInput: sanitizedRawInput } : {}),
  };
}

function enrichApprovalCardMarkdown(card: OutboundResponse, req: ApprovalRequest): OutboundResponse {
  const safeBaseMarkdown = redactSecrets(card.markdown);
  const extraLines: string[] = [];
  if (typeof req.matchedRule === "string" && req.matchedRule.trim().length > 0) {
    extraLines.push(`- **Matched Rule**: \`${req.matchedRule.trim().replace(/`/g, "'").slice(0, 120)}\``);
  }
  if (typeof req.matchedSnippet === "string" && req.matchedSnippet.trim().length > 0) {
    const cleanSnippet = redactSecrets(req.matchedSnippet)
      .replace(/[\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .replace(/`/g, "'")
      .trim()
      .slice(0, 200);
    if (cleanSnippet) {
      extraLines.push(`- **Trigger Line**: \`${cleanSnippet}\``);
    }
  }
  if (extraLines.length === 0) {
    return {
      ...card,
      markdown: safeBaseMarkdown,
    };
  }

  const extraBlock = extraLines.join("\n");
  const fenceIdx = safeBaseMarkdown.indexOf("\n```");
  const enrichedMarkdown =
    fenceIdx >= 0
      ? `${safeBaseMarkdown.slice(0, fenceIdx)}\n${extraBlock}${safeBaseMarkdown.slice(fenceIdx)}`
      : `${safeBaseMarkdown}\n${extraBlock}`;
  return {
    ...card,
    markdown: redactSecrets(enrichedMarkdown),
  };
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0]!, nums[1]!, nums[2]!, nums[3]!];
}

function isDisallowedIpv4Octets(a: number, b: number, c: number, d: number): boolean {
  // 0.0.0.0/8 (unspecified), 127.0.0.0/8 (loopback), 169.254.0.0/16 (link-local & cloud IMDS),
  // 100.100.100.200 (Alibaba Cloud IMDS)
  return (
    a === 0 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 100 && b === 100 && c === 100 && d === 200)
  );
}

function parseIpv6Words(rawIp: string): number[] | null {
  const noZone = rawIp.split("%")[0]?.trim().toLowerCase() ?? "";
  if (!noZone) return null;
  let normalized = noZone;
  if (normalized.includes(".")) {
    const lastColon = normalized.lastIndexOf(":");
    if (lastColon < 0) return null;
    const v4 = parseIpv4Octets(normalized.slice(lastColon + 1));
    if (!v4) return null;
    const hi = ((v4[0] << 8) | v4[1]).toString(16);
    const lo = ((v4[2] << 8) | v4[3]).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }
  const halves = normalized.split("::");
  if (halves.length > 2) return null;
  let groups: string[];
  if (halves.length === 2) {
    const left = halves[0] ? halves[0].split(":") : [];
    const right = halves[1] ? halves[1].split(":") : [];
    const missing = 8 - left.length - right.length;
    if (missing < 1) return null;
    groups = [...left, ...Array<string>(missing).fill("0"), ...right];
  } else {
    groups = normalized.split(":");
    if (groups.length !== 8) return null;
  }
  const words: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    words.push(parseInt(g, 16));
  }
  return words;
}

export function isDisallowedUpdateIp(rawIp: string): boolean {
  const stripped = rawIp.trim().replace(/^\[|\]$/g, "").split("%")[0] ?? "";
  const family = isIP(stripped);
  if (family === 4) {
    const octets = parseIpv4Octets(stripped);
    return !octets || isDisallowedIpv4Octets(octets[0], octets[1], octets[2], octets[3]);
  }
  if (family === 6) {
    const w = parseIpv6Words(stripped);
    if (!w) return true;
    const allZero = w.every((x) => x === 0);
    if (allZero) return true; // :: unspecified
    const isLoopback = w.slice(0, 7).every((x) => x === 0) && w[7] === 1;
    if (isLoopback) return true; // ::1 loopback
    if ((w[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
    // AWS EC2 IPv6 IMDS fd00:ec2::254
    if (
      w[0] === 0xfd00 &&
      w[1] === 0x0ec2 &&
      w[2] === 0 &&
      w[3] === 0 &&
      w[4] === 0 &&
      w[5] === 0 &&
      w[6] === 0 &&
      w[7] === 0x0254
    ) {
      return true;
    }
    // IPv4-translated IPv6 (::ffff:0:0:0/96, RFC 2765 — deprecated non-global SIIT prefix)
    const isV4Translated = w.slice(0, 4).every((x) => x === 0) && w[4] === 0xffff && w[5] === 0;
    if (isV4Translated) return true;
    // IPv4-mapped IPv6 (::ffff:0:0/96) & IPv4-compatible IPv6 (::a.b.c.d) & NAT64 (64:ff9b::/96)
    const isV4Mapped = w.slice(0, 5).every((x) => x === 0) && w[5] === 0xffff;
    const isV4Compat = w.slice(0, 6).every((x) => x === 0) && (w[6]! !== 0 || w[7]! > 1);
    const isNat64 = w[0] === 0x0064 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0);
    if (isV4Mapped || isV4Compat || isNat64) {
      const a = (w[6]! >> 8) & 0xff;
      const b = w[6]! & 0xff;
      const c = (w[7]! >> 8) & 0xff;
      const d = w[7]! & 0xff;
      if (isDisallowedIpv4Octets(a, b, c, d)) return true;
    }
    return false;
  }
  return false;
}

function isDisallowedUpdateHostname(rawHostname: string): boolean {
  const host = rawHostname
    .trim()
    .replace(/^\[|\]$/g, "")
    .replace(/\.+$/, "")
    .toLowerCase();
  if (!host) return true;
  if (host === "localhost" || host.endsWith(".localhost")) return true;
  if (
    host === "metadata" ||
    host === "metadata.google.internal" ||
    host.endsWith(".metadata.google.internal") ||
    host === "metadata.goog" ||
    host.endsWith(".metadata.goog") ||
    host === "metadata.azure.internal" ||
    host === "instance-data" ||
    host.startsWith("instance-data.") ||
    host.endsWith(".instance-data")
  ) {
    return true;
  }
  return false;
}

export function parseSafeUpdateEndpointUrl(raw?: string): string | null {
  if (!raw || !raw.trim()) return null;
  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      "endpoint query parameter must be a valid http(s) URL",
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Unsupported updater endpoint protocol "${parsed.protocol}"; only http: and https: are allowed`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      "Updater endpoint URL must not embed credentials",
    );
  }
  const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
  if (isDisallowedUpdateHostname(hostname)) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Updater endpoint host "${parsed.hostname}" is disallowed (loopback/metadata SSRF protection)`,
    );
  }
  if (isIP(hostname) !== 0 && isDisallowedUpdateIp(hostname)) {
    throw new GuardrailError(
      "INVALID_UPDATER_ENDPOINT",
      `Updater endpoint IP "${hostname}" is disallowed (loopback/link-local/unspecified SSRF protection)`,
    );
  }
  return parsed.toString();
}

export function compareSemver(a: string, b: string): number {
  const parse = (raw: string): { core: [number, number, number]; pre: string[] } => {
    const clean = raw.trim().replace(/^v/i, "").split("+")[0] ?? "";
    const dashIdx = clean.indexOf("-");
    const corePart = dashIdx >= 0 ? clean.slice(0, dashIdx) : clean;
    const prePart = dashIdx >= 0 ? clean.slice(dashIdx + 1) : "";
    const nums = corePart.split(".").map((seg) => {
      const m = /^\d+/.exec(seg.trim());
      return m ? Number(m[0]) : 0;
    });
    return {
      core: [nums[0] ?? 0, nums[1] ?? 0, nums[2] ?? 0],
      pre: prePart ? prePart.split(".").filter(Boolean) : [],
    };
  };

  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 3; i += 1) {
    if (pa.core[i]! !== pb.core[i]!) {
      return pa.core[i]! > pb.core[i]! ? 1 : -1;
    }
  }
  if (pa.pre.length === 0 && pb.pre.length === 0) return 0;
  if (pa.pre.length === 0) return 1;
  if (pb.pre.length === 0) return -1;
  const len = Math.max(pa.pre.length, pb.pre.length);
  for (let i = 0; i < len; i += 1) {
    const ia = pa.pre[i];
    const ib = pb.pre[i];
    if (ia === undefined) return -1;
    if (ib === undefined) return 1;
    const na = /^\d+$/.test(ia) ? Number(ia) : null;
    const nb = /^\d+$/.test(ib) ? Number(ib) : null;
    if (na !== null && nb !== null) {
      if (na !== nb) return na > nb ? 1 : -1;
    } else if (na !== null) {
      return -1;
    } else if (nb !== null) {
      return 1;
    } else if (ia !== ib) {
      return ia > ib ? 1 : -1;
    }
  }
  return 0;
}

function parseObservatoryQuery(
  rawRange?: string,
  rawRangeHours?: string,
): { range?: ObservatoryRange; rangeHours?: number } {
  let rangeHours: number | undefined;
  if (rawRangeHours !== undefined && rawRangeHours.trim() !== "") {
    const hours = Number(rawRangeHours.trim());
    if (!Number.isFinite(hours) || hours <= 0 || hours > 24 * 365 * 5) {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        `Invalid rangeHours "${rawRangeHours}": must be a positive number`,
      );
    }
    rangeHours = hours;
  }
  let range: ObservatoryRange | undefined;
  if (rawRange !== undefined && rawRange.trim() !== "") {
    const norm = rawRange.trim().toLowerCase();
    const parsed = ObservatoryRangeSchema.safeParse(norm);
    if (!parsed.success) {
      throw new GuardrailError(
        "VALIDATION_ERROR",
        `Invalid range "${rawRange}": expected today, 24h, 7d, 30d, or all`,
      );
    }
    range = parsed.data;
  }
  return {
    ...(range ? { range } : {}),
    ...(rangeHours !== undefined ? { rangeHours } : {}),
  };
}

function tryParseJsonObject(raw: unknown): Record<string, unknown> | null {
  if (!raw) return null;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("{") && !trimmed.startsWith("[")) return null;
    try {
      return tryParseJsonObject(JSON.parse(trimmed) as unknown);
    } catch {
      return null;
    }
  }
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const rec = item as Record<string, unknown>;
        if (rec.type === "text" && typeof rec.text === "string") {
          const inner = tryParseJsonObject(rec.text);
          if (inner) return inner;
        }
      }
    }
    return null;
  }
  if (typeof raw === "object") {
    const rec = raw as Record<string, unknown>;
    if (Array.isArray(rec.content)) {
      const inner = tryParseJsonObject(rec.content);
      if (inner) return inner;
    }
    return rec;
  }
  return null;
}

function extractDelegationLinkageFromRaw(
  raw: unknown,
): { delegatedSessionId?: string; batchId?: string } {
  const rec = tryParseJsonObject(raw);
  if (!rec) return {};
  let delegatedSessionId =
    typeof rec.delegatedSessionId === "string" && rec.delegatedSessionId.trim().length > 0
      ? rec.delegatedSessionId.trim()
      : typeof rec.childSessionId === "string" && rec.childSessionId.trim().length > 0
        ? rec.childSessionId.trim()
        : typeof rec.targetSessionId === "string" && rec.targetSessionId.trim().length > 0
          ? rec.targetSessionId.trim()
          : undefined;
  if (!delegatedSessionId && Array.isArray(rec.tasks)) {
    for (const t of rec.tasks) {
      if (t && typeof t === "object" && !Array.isArray(t)) {
        const taskRec = t as Record<string, unknown>;
        const sid =
          typeof taskRec.delegatedSessionId === "string" && taskRec.delegatedSessionId.trim().length > 0
            ? taskRec.delegatedSessionId.trim()
            : typeof taskRec.childSessionId === "string" && taskRec.childSessionId.trim().length > 0
              ? taskRec.childSessionId.trim()
              : undefined;
        if (sid) {
          delegatedSessionId = sid;
          break;
        }
      }
    }
  }
  const batchId =
    typeof rec.batchId === "string" && rec.batchId.trim().length > 0 ? rec.batchId.trim() : undefined;
  return {
    ...(delegatedSessionId ? { delegatedSessionId } : {}),
    ...(batchId ? { batchId } : {}),
  };
}

function sanitizeTextForClosure(text: string): string {
  return redactSecrets(text);
}

export interface SuggestedWorkstreamDraft {
  title: string;
  summary: string;
  contentMd: string;
  targetScope: DraftApprovalScope;
  kind: "skill" | "invariant";
  sourceSessionId?: string;
}

/**
 * Single-authority Hub server:
 * - Hono HTTP control API + HMAC-signed Artifact Store + session-scoped MCP-over-ACP HTTP gateway
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth + non-loopback pairing guard
 * - Real-time UI event WS (`/ws/ui`), end-to-end real-`ack` Browser Stream proxy (`/ws/browser/:nodeId/:profileId`),
 *   and bidirectional interactive PTY WS proxy (`/ws/pty/:nodeId/:name`)
 * - Priority send queues (`control` > `normal` > `stream`) + 4-lane OutboxWorker with restart recovery
 * - Platform-agnostic ChannelGateway + Three-Layer KnowledgeRegistry + Multi-Bot Collaboration + HubCronScheduler
 */
const gzipAsync = promisify(gzip);
const HUB_JSON_GZIP_MIN_BYTES = 2048;

function acceptsGzipEncoding(header: string | undefined): boolean {
  if (!header) return false;
  for (const rawPart of header.split(",")) {
    const [rawEnc, ...params] = rawPart.trim().toLowerCase().split(";");
    if (rawEnc?.trim() !== "gzip") continue;
    let q = 1;
    for (const param of params) {
      const [k, v] = param.split("=").map((s) => s.trim());
      if (k === "q" && v !== undefined) {
        const parsed = Number(v);
        if (Number.isFinite(parsed)) q = parsed;
      }
    }
    if (q > 0) return true;
  }
  return false;
}

export class HubServer {
  public readonly coreDb: CoreDatabase;
  public readonly eventBus: CoreEventBus;
  public readonly orchestrator: CoreOrchestrator;
  public readonly outbox: OutboxWorker;
  public readonly artifacts: ArtifactStore;
  public readonly knowledge: KnowledgeRegistry;
  public readonly channels: ChannelGateway;
  public readonly tools: ControlledToolGateway;
  public readonly cron: HubCronScheduler;
  public readonly browserLeases = new BrowserLeaseRegistry();
  public readonly app: Hono;
  public readonly apiToken: string;

  private server: ServerType | null = null;
  private wss: WebSocketServer | null = null;
  private staleTurnTimer: NodeJS.Timeout | null = null;
  private nodeHealthTimer: NodeJS.Timeout | null = null;
  private uiHeartbeatTimer: NodeJS.Timeout | null = null;
  private artifactPruneTimer: NodeJS.Timeout | null = null;
  private browserLeaseSweepTimer: NodeJS.Timeout | null = null;
  private lifecycleStartupTimer: NodeJS.Timeout | null = null;
  private lifecycleRetryTimer: NodeJS.Timeout | null = null;
  private lifecycleRetryAttempts = 0;
  private lifecycleReconcileInFlight = false;
  private startedAt = Date.now();
  private readonly profileName: string;
  private readonly profileLogsDir?: string;
  private readonly hubVersion: string;
  private readonly lifecycleResumeDelayMs: number;
  private readonly lifecycleLauncher?: HubLifecycleLauncher;
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly uiClients = new Set<WebSocket>();
  private readonly uiClientAlive = new WeakMap<WebSocket, boolean>();
  /** Key: `viewerId` -> per-viewer state for `/ws/browser/:nodeId/:profileId` */
  private readonly browserViewers = new Map<string, BrowserViewerEntry>();
  /** Key: `${nodeId}::${profileId}` -> set of active `viewerId`s */
  private readonly browserViewersByProfile = new Map<string, Set<string>>();
  /** Key: `${nodeId}::${profileId}` -> active exclusive interactive takeover lock (auto-expires after inactivity TTL) */
  private readonly interactiveProfileLocks = new Map<string, InteractiveProfileLock>();
  /** Key: `leaseId` -> paused lease metadata for fast-fail Bot MCP intercepts */
  private readonly pausedLeases = new Map<string, PausedBrowserLeaseEntry>();
  /** Per-node in-flight mutex for owner-only `POST /api/v1/nodes/:nodeId/doctor/sync` */
  private readonly doctorSyncInFlight = new Set<string>();
  /** Guards concurrent async browser takeover resume turn dispatches per session */
  private readonly takeoverResumeInFlight = new Set<string>();
  private readonly decisionResumeInFlight = new Set<string>();
  /** Key: `${nodeId}::${name}` -> set of interactive PTY WebSocket clients */
  private readonly ptyClients = new Map<string, Set<WebSocket>>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly sessionLastCwd = new Map<string, string>();
  /** Tracks last injected Workstream `briefMd` SHA-256 hash per session for Turn 2+ warm-session refreshes. */
  private readonly sessionBriefHashes = new Map<string, string>();
  /** Tracks in-flight tool_start categories by session -> callId to enrich tool_end delegation linkage. */
  private readonly toolCallCategoriesBySession = new Map<string, Map<string, ToolCategory>>();
  /** Guards concurrent async child-report wakeups when Fast-Tier continuity brief generation is configured. */
  private readonly childReportFlushInFlight = new Set<string>();
  private readonly nodeEnrollTokens = new Map<string, NodeEnrollTokenRecord>();
  private readonly updateManifestUrl: string;
  private readonly configuredLoopbackUpdateUrl: string | null;
  private readonly updateDnsLookup: (
    hostname: string,
  ) => Promise<Array<{ address: string; family?: number }>>;
  private readonly updateFetch: typeof fetch;
  private readonly closureSynthesisTimeoutMs: number;
  private readonly generateWorkstreamClosureSummary?: HubServerOptions["generateWorkstreamClosureSummary"];
  private readonly ephemeralRunResolvers = new Map<
    string,
    { resolve: (text: string) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readonly cachedLatestUpdates = new Map<string, CachedLatestUpdate>();
  private readonly inFlightUpdateFetches = new Map<string, Promise<CachedLatestUpdate>>();
  private readonly trustedKeys: Map<string, string>;
  private readonly allowAutoEnroll: boolean;
  private readonly requireNodeEnrollToken: boolean;
  private readonly staleInflightTurnTtlMs: number;
  private readonly nodePingIntervalMs: number;
  private readonly nodeMaxMissedPongs: number;
  private readonly nodeHeartbeatTimeoutMs: number;
  private readonly uiPingIntervalMs: number;
  private readonly artifactPruneIntervalMs: number;
  private readonly browserLeaseSweepIntervalMs: number;
  private readonly browserLeaseIdleTtlMs: number;
  private readonly interactiveProfileLockTtlMs: number;
  private readonly allowInsecureDesktopCuaTransport: boolean;
  private readonly maxArtifactUploadBytes: number;
  private readonly ephemeralTempDirs: string[] = [];
  private readonly staticMcpServers: McpServerConfig[];
  private readonly host: string;
  private readonly configuredPublicBaseUrl?: string;
  private readonly requestedPort: number;
  private readonly defaultBotId?: string;
  private channelRoutes: ChannelRouteRule[];
  private readonly channelDefaultBots: Map<string, string>;
  private readonly defaultCwd?: string;
  private readonly defaultUseSandbox: boolean;
  private readonly hasContinuityBriefGenerator: boolean;
  private readonly webDistDir?: string;
  private readonly webBundles: WebBundleRegistry;
  private readonly cookieSecret: string;
  private readonly extraAllowedOrigins: Set<string>;
  private readonly unsubscribeBus: () => void;
  private readonly unsubscribeUiEphemeral: () => void;
  private readonly unsubscribeUiDurable: () => void;
  private readonly unsubscribeJobsAutoDismissed: () => void;
  private boundPort = 0;

  constructor(opts: HubServerOptions) {
    this.host = opts.host ?? "127.0.0.1";
    this.updateManifestUrl =
      opts.updateManifestUrl?.trim() ||
      process.env.NOUS_UPDATER_ENDPOINT?.trim() ||
      DEFAULT_UPDATE_MANIFEST_URL;
    this.configuredLoopbackUpdateUrl = (() => {
      const explicit = opts.updateManifestUrl?.trim();
      if (!explicit) return null;
      try {
        const parsed = new URL(explicit);
        if ((parsed.protocol === "http:" || parsed.protocol === "https:") && !parsed.username && !parsed.password) {
          const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
          if (host === "127.0.0.1" || host === "::1" || host === "localhost") {
            return parsed.toString();
          }
        }
      } catch {
        // Invalid URL handled at fetch time
      }
      return null;
    })();
    this.updateDnsLookup =
      opts.updateDnsLookup ??
      (async (hostname: string) => {
        const res = await dnsLookup(hostname, { all: true, verbatim: true });
        return res.map((r) => ({ address: r.address, family: r.family }));
      });
    this.updateFetch = opts.updateFetch ?? fetch;
    this.closureSynthesisTimeoutMs = Math.max(200, opts.closureSynthesisTimeoutMs ?? 25_000);
    this.generateWorkstreamClosureSummary = opts.generateWorkstreamClosureSummary;
    const rawPublicBase = opts.publicBaseUrl ?? process.env.NOUS_PUBLIC_BASE_URL;
    this.configuredPublicBaseUrl = rawPublicBase?.trim()
      ? rawPublicBase.trim().replace(/\/+$/, "")
      : undefined;
    this.requestedPort = opts.port ?? 0;
    this.allowAutoEnroll = opts.allowAutoEnroll ?? true;
    this.requireNodeEnrollToken = opts.requireNodeEnrollToken ?? !isLoopbackBindHost(this.host);
    this.staleInflightTurnTtlMs = opts.staleInflightTurnTtlMs ?? 5 * 60_000;
    this.nodePingIntervalMs = opts.nodePingIntervalMs ?? 15_000;
    this.nodeMaxMissedPongs = Math.max(1, opts.nodeMaxMissedPongs ?? 2);
    this.nodeHeartbeatTimeoutMs = Math.max(100, opts.nodeHeartbeatTimeoutMs ?? 45_000);
    this.uiPingIntervalMs = opts.uiPingIntervalMs ?? UI_WS_PING_INTERVAL_MS;
    this.artifactPruneIntervalMs = opts.artifactPruneIntervalMs ?? DEFAULT_ARTIFACT_PRUNE_INTERVAL_MS;
    this.browserLeaseSweepIntervalMs =
      opts.browserLeaseSweepIntervalMs ?? DEFAULT_BROWSER_LEASE_SWEEP_INTERVAL_MS;
    this.browserLeaseIdleTtlMs = Math.max(1, opts.browserLeaseIdleTtlMs ?? DEFAULT_BROWSER_LEASE_IDLE_TTL_MS);
    this.interactiveProfileLockTtlMs = Math.max(
      1,
      opts.interactiveProfileLockTtlMs ?? DEFAULT_INTERACTIVE_PROFILE_LOCK_TTL_MS,
    );
    const rawEnvInsecureCua = process.env.NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT?.trim().toLowerCase();
    const envAllowInsecureCua =
      rawEnvInsecureCua === "1" ||
      rawEnvInsecureCua === "true" ||
      rawEnvInsecureCua === "yes" ||
      rawEnvInsecureCua === "on"
        ? true
        : rawEnvInsecureCua === "0" ||
            rawEnvInsecureCua === "false" ||
            rawEnvInsecureCua === "no" ||
            rawEnvInsecureCua === "off"
          ? false
          : undefined;
    this.allowInsecureDesktopCuaTransport =
      opts.allowInsecureDesktopCuaTransport ?? envAllowInsecureCua ?? false;
    this.maxArtifactUploadBytes = Math.max(1, opts.maxArtifactUploadBytes ?? MAX_ARTIFACT_UPLOAD_BYTES);
    this.staticMcpServers = (opts.mcpServers ?? []).map((srv) => McpServerConfigSchema.parse(srv));
    this.trustedKeys = new Map(Object.entries(opts.trustedNodeKeys ?? {}));
    this.defaultBotId = opts.defaultBotId;
    this.channelRoutes = [...(opts.channelRoutes ?? [])];
    this.channelDefaultBots = new Map(Object.entries(opts.channelDefaultBots ?? {}));
    this.defaultCwd = opts.defaultCwd;
    const rawEnvSandbox = process.env.NOUS_DEFAULT_USE_SANDBOX?.trim().toLowerCase();
    const envDefaultSandbox =
      rawEnvSandbox === "1" || rawEnvSandbox === "true" || rawEnvSandbox === "yes" || rawEnvSandbox === "on"
        ? true
        : rawEnvSandbox === "0" || rawEnvSandbox === "false" || rawEnvSandbox === "no" || rawEnvSandbox === "off"
          ? false
          : undefined;
    this.defaultUseSandbox = opts.defaultUseSandbox ?? envDefaultSandbox ?? false;
    this.hasContinuityBriefGenerator = typeof opts.generateContinuityBrief === "function";
    this.webDistDir = opts.webDistDir ? resolve(opts.webDistDir) : undefined;
    this.profileName = opts.profileName?.trim() || process.env.NOUS_PROFILE?.trim() || "default";
    this.profileLogsDir = opts.profileLogsDir ? resolve(opts.profileLogsDir) : undefined;
    this.hubVersion = opts.hubVersion?.trim() || HUB_VERSION;
    this.lifecycleResumeDelayMs =
      opts.lifecycleResumeDelayMs !== undefined
        ? Math.max(0, Math.trunc(opts.lifecycleResumeDelayMs))
        : 6_000;
    this.lifecycleLauncher = opts.lifecycleLauncher;
    this.webBundles = new WebBundleRegistry({
      webDistDir: this.webDistDir,
      hubVersion: this.hubVersion,
    });

    const hmacSecret = opts.hmacSecret ?? randomUUID();
    this.apiToken = opts.apiToken ?? process.env.NOUS_API_TOKEN ?? generateApiToken();
    this.cookieSecret = `${hmacSecret}:nous-session-cookie`;
    const envAllowedOrigins = (process.env.NOUS_ALLOWED_ORIGINS ?? "")
      .split(",")
      .map((o) => o.trim())
      .filter(Boolean);
    this.extraAllowedOrigins = new Set(
      [...(opts.allowedOrigins ?? []), ...envAllowedOrigins]
        .map((o) => o.trim().replace(/\/$/, "").toLowerCase())
        .filter(Boolean),
    );
    if (this.configuredPublicBaseUrl) {
      try {
        this.extraAllowedOrigins.add(new URL(this.configuredPublicBaseUrl).origin.toLowerCase());
      } catch {
        // Ignore malformed URL here; validated elsewhere if configured via profile schema
      }
    }

    this.coreDb = new CoreDatabase(opts.dbPath);
    this.eventBus = new CoreEventBus();
    this.orchestrator = new CoreOrchestrator(this.coreDb, this.eventBus, {
      ...(opts.generateContinuityBrief
        ? { generateContinuityBrief: opts.generateContinuityBrief }
        : {}),
      ...(opts.continuityBriefTimeoutMs !== undefined
        ? { continuityBriefTimeoutMs: opts.continuityBriefTimeoutMs }
        : {}),
      redactSecrets,
    });
    this.outbox = new OutboxWorker(this.orchestrator, {
      pollIntervalMs: opts.outboxPollMs ?? 30,
      baseRetryDelayMs: opts.outboxBaseRetryDelayMs ?? 500,
      onCheckpointUnlocked: (sessionId) => {
        if (!this.handleSessionBecameIdleForTakeovers(sessionId)) {
          void this.flushQueuedChildReportsIfIdle(sessionId);
        }
      },
    });
    const resolvedArtifactDir =
      opts.artifactDir ??
      (opts.dbPath === ":memory:"
        ? join(tmpdir(), `nous-artifacts-${randomUUID().slice(0, 8)}`)
        : `${opts.dbPath}.artifacts`);
    if (!opts.artifactDir && opts.dbPath === ":memory:") {
      this.ephemeralTempDirs.push(resolvedArtifactDir);
    }
    this.artifacts = new ArtifactStore(this.coreDb, resolvedArtifactDir, hmacSecret);

    const resolvedKnowledgeDir =
      opts.knowledgeDir ??
      (opts.dbPath === ":memory:"
        ? join(tmpdir(), `nous-knowledge-${randomUUID().slice(0, 8)}`)
        : `${opts.dbPath}.knowledge`);
    if (!opts.knowledgeDir && opts.dbPath === ":memory:") {
      this.ephemeralTempDirs.push(resolvedKnowledgeDir);
    }
    this.knowledge = new KnowledgeRegistry(resolvedKnowledgeDir, {
      externalSkillDirs: opts.externalSkillDirs,
    });
    const sanitizedToolOrchestrator = new Proxy(this.orchestrator, {
      get: (target, prop, receiver) => {
        if (prop === "recordApprovalRequest") {
          return (req: ApprovalRequest) =>
            target.recordApprovalRequest(sanitizeApprovalRequestForPersistence(req));
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    this.tools = new ControlledToolGateway(
      sanitizedToolOrchestrator,
      this.eventBus,
      hmacSecret,
      opts.approvalTimeoutMs ?? 300_000,
    );

    this.channels = new ChannelGateway(
      {
        claimIdempotency: (channelId, key) =>
          this.orchestrator.claimChannelIdempotency(channelId, key),
        resolveOrCreateSession: async ({
          channelId,
          externalKey,
          conversationKey,
          threadKey,
          envelope,
        }) => {
          const route = resolveChannelRoute({
            rules: this.channelRoutes,
            channelDefaultBots: Object.fromEntries(this.channelDefaultBots),
            hubDefaultBotId: this.defaultBotId,
            channelId,
            conversationKey,
            text: envelope.text,
          });
          const routedBot = route ? this.orchestrator.getBotByNameOrId(route.botRef) : null;
          const bindingKey =
            route?.matchedMention && routedBot ? `${externalKey}::bot=${routedBot.id}` : externalKey;

          const existing = this.orchestrator.getChannelBinding(channelId, bindingKey);
          if (existing) {
            const sess = this.orchestrator.getSession(existing.sessionId);
            if (sess && sess.status !== "closed" && (!routedBot || sess.botId === routedBot.id)) {
              const hasNonOwnerTraffic =
                Boolean(existing.meta.hasNonOwnerTraffic) || !envelope.sender.isOwner;
              if (
                (envelope.channelMeta && Object.keys(envelope.channelMeta).length > 0) ||
                (!envelope.sender.isOwner && !existing.meta.hasNonOwnerTraffic)
              ) {
                const prevChannelMeta = this.extractBindingChannelMeta(existing.meta) ?? {};
                this.orchestrator.upsertChannelBinding(channelId, bindingKey, sess.id, {
                  ...existing.meta,
                  conversationKey,
                  threadKey,
                  ...(hasNonOwnerTraffic ? { hasNonOwnerTraffic: true } : {}),
                  ...(envelope.channelMeta
                    ? { channelMeta: { ...prevChannelMeta, ...envelope.channelMeta } }
                    : {}),
                });
              }
              const bot = this.orchestrator.getBot(sess.botId);
              return { sessionId: sess.id, cwd: this.defaultCwd ?? bot?.homeDir ?? process.cwd() };
            }
          }

          const bot =
            routedBot ??
            (this.defaultBotId ? this.orchestrator.getBotByNameOrId(this.defaultBotId) : null) ??
            this.orchestrator.listBots()[0];
          if (!bot) {
            throw new Error("No Bot configured on Hub to handle inbound channel message");
          }
          const session = this.orchestrator.createSession({
            botId: bot.id,
            entityKey: `${channelId}:${bindingKey}`,
          });
          this.orchestrator.upsertChannelBinding(channelId, bindingKey, session.id, {
            conversationKey,
            threadKey,
            ...(!envelope.sender.isOwner ? { hasNonOwnerTraffic: true } : {}),
            ...(envelope.channelMeta ? { channelMeta: envelope.channelMeta } : {}),
          });
          return { sessionId: session.id, cwd: this.defaultCwd ?? bot.homeDir };
        },
        submitTurn: async ({
          callerId,
          requestId,
          sessionId,
          cwd,
          userPrompt,
          attachments,
          permissionLevel,
        }) => {
          const resolvedArtifacts = this.resolveTurnArtifacts(attachments, undefined, {
            skipUnknown: true,
          });
          await this.submitTurnWithBriefRefreshAsync({
            callerId,
            requestId,
            sessionId,
            cwd,
            userPrompt,
            artifacts: resolvedArtifacts,
            permissionLevel,
            useSandbox: this.defaultUseSandbox,
          });
        },
        resolveApproval: async ({ approvalId, sessionId, decision, resolvedBy }) => {
          this.orchestrator.resolveApproval({
            approvalId,
            sessionId,
            decision,
            resolvedBy,
            dispatchToNode: !this.tools.isPendingHubApproval(approvalId),
          });
        },
        reviewSkillDraft: async ({ draftId, approve }) => {
          return this.reviewAndApplySkillDraft({ draftId, approve });
        },
        resolveBrowserTakeover: async ({ takeoverId, decision, note, resolvedBy, envelope }) => {
          if (!isAuthorizedOwner(envelope)) {
            return {
              status: "forbidden",
              error: "FORBIDDEN: Only the owner can resolve browser takeovers.",
            };
          }
          try {
            const outcome = await this.completeOrCancelBrowserTakeover({
              takeoverId,
              decision,
              resolvedBy,
              ...(note ? { note } : {}),
              runSsoProbe: false,
            });
            if (outcome.supersededReason) {
              return {
                status: outcome.takeover.status,
                message: `Browser takeover \`${takeoverId}\` was already superseded (${outcome.supersededReason}).`,
              };
            }
            return {
              status: outcome.takeover.status,
              message:
                decision === "complete"
                  ? `Browser takeover \`${takeoverId}\` completed.${outcome.resumed ? " Resuming Bot session." : ""}`
                  : `Browser takeover \`${takeoverId}\` cancelled.`,
            };
          } catch (err) {
            if (err instanceof GuardrailError) {
              return { status: "error", error: `${err.code}: ${err.message}` };
            }
            throw err;
          }
        },
        cancelSession: async (sessionId, reason) => {
          const openBefore = this.orchestrator.listPendingBrowserTakeovers({ sessionId });
          const res = this.orchestrator.cancelSessionTree(sessionId, reason);
          let takeoversChanged = openBefore.length > 0;
          for (const cancelledId of res.cancelledSessionIds) {
            this.reclaimSessionBrowserLeases(cancelledId);
            if (this.cleanupSessionTakeoverRuntimeState(cancelledId, { unpauseOnNode: false })) {
              takeoversChanged = true;
            }
          }
          if (takeoversChanged) {
            this.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
              reason: "session_cancel",
              sessionIds: res.cancelledSessionIds,
            });
          }
          this.wakeAffectedBatchParents(res.affectedBatchParents);
        },
      },
      { nonOwnerMode: opts.nonOwnerMode ?? "ignore" },
    );

    this.cron = new HubCronScheduler(
      {
        listJobs: () => this.orchestrator.listCronJobs(),
        markJobRan: (id, now) => this.orchestrator.markCronJobRan(id, now),
        claimOneShotJob: (id, now) => this.orchestrator.claimOneShotCronJob(id, now),
        onTrigger: async (job, now) => {
          await this.executeCronJob(job, now);
        },
      },
      opts.cronTickMs ?? 10_000,
    );

    this.registerBuiltinControlledTools();
    this.registerOutboxHandlers();
    this.unsubscribeBus = this.wireDurableEventListeners();
    this.unsubscribeUiEphemeral = this.eventBus.onDelta((evt) => {
      const rootSessionId =
        evt.rootSessionId ?? this.orchestrator.getSession(evt.sessionId)?.rootSessionId;
      this.broadcastUi({
        scope: "ephemeral",
        event: rootSessionId ? { ...evt, rootSessionId } : evt,
      });
    });
    this.unsubscribeUiDurable = this.eventBus.onDurable((evt) => {
      if (evt.kind === "browser_takeover_req") {
        this.broadcastUi({
          scope: "durable",
          event: {
            ...evt,
            payload: this.enrichTakeoverEventPayload(evt.payload),
          },
        });
        return;
      }
      if (evt.kind === "session_rolled_over") {
        const enrichedPayload = this.enrichRolloverEventPayload(evt.sessionId, evt.payload);
        const wsId =
          typeof enrichedPayload.workstreamId === "string" && enrichedPayload.workstreamId
            ? enrichedPayload.workstreamId
            : (this.orchestrator.getSession(evt.sessionId)?.workstreamId ?? undefined);
        this.broadcastUi({
          scope: "durable",
          event: {
            ...evt,
            ...(wsId ? { workstreamId: wsId } : {}),
            payload: wsId ? { ...enrichedPayload, workstreamId: wsId } : enrichedPayload,
          },
        });
        return;
      }
      const isWorkstreamRefreshKind =
        evt.kind === "assistant_final" ||
        evt.kind === "usage" ||
        evt.kind === "plan_update" ||
        evt.kind === "error" ||
        evt.kind === "cancelled" ||
        (evt.kind === "job_state" &&
          typeof evt.payload === "object" &&
          evt.payload !== null &&
          !Array.isArray(evt.payload) &&
          (evt.payload as { state?: unknown }).state === "cancelled");
      if (isWorkstreamRefreshKind) {
        const wsId = this.orchestrator.getSession(evt.sessionId)?.workstreamId;
        if (wsId) {
          const payloadWithWs =
            evt.payload && typeof evt.payload === "object" && !Array.isArray(evt.payload)
              ? { ...(evt.payload as Record<string, unknown>), workstreamId: wsId }
              : evt.payload;
          this.broadcastUi({
            scope: "durable",
            event: {
              ...evt,
              workstreamId: wsId,
              payload: payloadWithWs,
            },
          });
          return;
        }
      }
      this.broadcastUi({ scope: "durable", event: evt });
    });
    this.unsubscribeJobsAutoDismissed = this.orchestrator.onJobsAutoDismissed((info) => {
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "jobs_updated",
          sessionId: info.sessionId,
          payload: {
            action: "auto_dismiss",
            sessionId: info.sessionId,
            ...(info.cronJobId ? { cronJobId: info.cronJobId } : {}),
            dismissedCount: info.dismissedCount,
          },
          createdAt: info.timestamp,
        },
      });
    });
    this.app = this.buildHttpApp();
  }

  public get port(): number {
    return this.boundPort;
  }

  /**
   * Reachable HTTP base URL advertised to remote nodes, MCP endpoints, and Artifact downloads.
   * Never emits wildcard `0.0.0.0` / `::` (uses explicit `publicBaseUrl`, falling back to `127.0.0.1`).
   */
  public get baseUrl(): string {
    if (this.configuredPublicBaseUrl) {
      return this.configuredPublicBaseUrl;
    }
    const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
    return `http://${dialHost}:${this.boundPort}`;
  }

  /** Reachable WebSocket `/ws/node` URL derived from `baseUrl` (never wildcard `0.0.0.0`). */
  public get wsNodeUrl(): string {
    const wsBase = this.baseUrl.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
    return `${wsBase}/ws/node`;
  }

  /** Loopback-normalized local WS URL for co-located `all-in-one` NodeAgent dialing. */
  public get localWsNodeUrl(): string {
    const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
    return `ws://${dialHost}:${this.boundPort}/ws/node`;
  }

  /** Effective default OS sandbox setting for ACP turns (`false` unless explicitly enabled). */
  public get defaultUseSandboxEnabled(): boolean {
    return this.defaultUseSandbox;
  }

  /** Whether non-loopback cleartext ws:// Desktop CUA RPCs are explicitly permitted (`false` by default). */
  public get allowInsecureDesktopCuaTransportEnabled(): boolean {
    return this.allowInsecureDesktopCuaTransport;
  }

  /**
   * Resolves the best reachable base URL for an HTTP request context (e.g. Artifact `downloadUrl`):
   * 1. Explicit `publicBaseUrl` if configured.
   * 2. Request `Host` + `X-Forwarded-Proto` when Hub binds a wildcard address (`0.0.0.0` / `::`).
   * 3. `this.baseUrl` (loopback fallback).
   */
  public resolveRequestBaseUrl(headers?: {
    host?: string;
    xForwardedProto?: string;
  }): string {
    if (this.configuredPublicBaseUrl) {
      return this.configuredPublicBaseUrl;
    }
    if (isWildcardBindHost(this.host) && headers?.host?.trim()) {
      const rawHost = headers.host.trim();
      const rawProto = headers.xForwardedProto?.split(",")[0]?.trim().toLowerCase();
      const proto = rawProto === "https" ? "https" : "http";
      return `${proto}://${rawHost}`;
    }
    return this.baseUrl;
  }

  /**
   * Direct in-process `ArtifactBridge` for Hub-hosted IM channels (Feishu / Telegram),
   * avoiding HTTP loopback overhead while generating valid HMAC-signed download URLs.
   */
  public createChannelArtifactBridge(): ArtifactBridge {
    return {
      upload: async ({ data, mimeType, sessionId }) => {
        const meta = this.artifacts.put({ data, mimeType, sessionId });
        const token = this.artifacts.signToken(meta.id);
        return {
          artifactId: meta.id,
          mimeType: meta.mimeType,
          byteSize: meta.byteSize,
          downloadUrl: `${this.baseUrl}/api/v1/artifacts/${meta.id}?token=${token}`,
        };
      },
      download: async (artifactId) => {
        const found = this.artifacts.readBytes(artifactId);
        if (!found) {
          throw new Error(`Artifact not found: ${artifactId}`);
        }
        return { data: found.data, mimeType: found.meta.mimeType };
      },
    };
  }

  /**
   * Mints a short-lived pairing/enrollment token for registering a new remote node against a non-loopback Hub.
   */
  public issueNodeEnrollToken(opts: {
    ttlMs?: number;
    maxUses?: number;
    note?: string;
  } = {}): { token: string; expiresAt: number; maxUses: number } {
    const ttlMs = Math.max(10_000, opts.ttlMs ?? 15 * 60_000);
    const maxUses = Math.max(1, opts.maxUses ?? 1);
    const token = `nous_enroll_${randomBytes(24).toString("hex")}`;
    const expiresAt = Date.now() + ttlMs;
    this.nodeEnrollTokens.set(token, { expiresAt, maxUses, uses: 0, note: opts.note });
    return { token, expiresAt, maxUses };
  }

  private verifyAndConsumeNodeEnrollToken(provided: string | undefined): boolean {
    const candidate = provided?.trim();
    if (!candidate) return false;
    if (timingSafeTokenEqual(candidate, this.apiToken)) {
      return true;
    }
    const now = Date.now();
    let matchedKey: string | null = null;
    for (const [token, rec] of this.nodeEnrollTokens.entries()) {
      if (rec.expiresAt <= now) {
        this.nodeEnrollTokens.delete(token);
        continue;
      }
      if (timingSafeTokenEqual(candidate, token)) {
        matchedKey = token;
      }
    }
    if (!matchedKey) return false;
    const rec = this.nodeEnrollTokens.get(matchedKey)!;
    rec.uses += 1;
    if (rec.uses >= rec.maxUses) {
      this.nodeEnrollTokens.delete(matchedKey);
    }
    return true;
  }

  public registerChannel(adapter: ChannelAdapter, opts?: { defaultBotId?: string }): void {
    this.channels.register(adapter);
    if (opts?.defaultBotId) {
      this.channelDefaultBots.set(adapter.id, opts.defaultBotId);
    }
    adapter.hydrateBindings?.(this.orchestrator.listChannelBindingsByChannel(adapter.id));
  }

  public setChannelRoutes(routes: ChannelRouteRule[]): void {
    this.channelRoutes = [...routes];
  }

  public addChannelRoute(rule: ChannelRouteRule): void {
    this.channelRoutes.push(rule);
  }

  public isOriginAllowed(origin: string, requestHost?: string): boolean {
    const norm = origin.trim().replace(/\/$/, "").toLowerCase();
    if (!norm) return false;
    if (this.extraAllowedOrigins.has(norm)) return true;

    // Same-origin check against the HTTP/WS Host header (allows LAN browsers on http://<lan-ip>:<port>
    // while strictly blocking cross-origin third-party websites)
    if (requestHost?.trim()) {
      try {
        const parsed = new URL(norm);
        if (
          (parsed.protocol === "http:" || parsed.protocol === "https:") &&
          parsed.host.toLowerCase() === requestHost.trim().toLowerCase()
        ) {
          return true;
        }
      } catch {
        return false;
      }
    }

    const port = this.boundPort || this.requestedPort;
    const defaults = new Set<string>([
      "tauri://localhost",
      "http://tauri.localhost",
      "https://tauri.localhost",
      "nous-app://localhost",
      "http://nous-app.localhost",
      "https://nous-app.localhost",
    ]);
    if (port > 0) {
      defaults.add(`http://127.0.0.1:${port}`);
      defaults.add(`http://localhost:${port}`);
      if (!isWildcardBindHost(this.host)) {
        defaults.add(`http://${this.host.toLowerCase()}:${port}`);
      }
    }
    return defaults.has(norm);
  }

  private isControlRequestAuthorized(
    headers: { authorization?: string; cookie?: string },
    queryToken?: string | null,
  ): boolean {
    const bearer = extractBearerToken(headers.authorization);
    if (bearer && timingSafeTokenEqual(bearer, this.apiToken)) {
      return true;
    }
    const cookieVal = parseCookieValue(headers.cookie, SESSION_COOKIE_NAME);
    if (cookieVal && verifySessionCookie(this.cookieSecret, cookieVal)) {
      return true;
    }
    if (queryToken && timingSafeTokenEqual(queryToken, this.apiToken)) {
      return true;
    }
    return false;
  }

  private rejectUpgrade(socket: import("node:stream").Duplex, status: 401 | 403, error: string): void {
    const statusText = status === 401 ? "Unauthorized" : "Forbidden";
    const body = JSON.stringify({ error });
    socket.write(
      `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
    );
    socket.destroy();
  }

  public async start(): Promise<{
    host: string;
    port: number;
    wsNodeUrl: string;
    localWsNodeUrl: string;
    baseUrl: string;
  }> {
    if (this.server) {
      return {
        host: this.host,
        port: this.boundPort,
        wsNodeUrl: this.wsNodeUrl,
        localWsNodeUrl: this.localWsNodeUrl,
        baseUrl: this.baseUrl,
      };
    }

    await this.knowledge.init();

    // Recover any non-turn inflight Outbox rows orphaned by a prior crash/restart
    // BEFORE starting OutboxWorker so checkpoint/channel barriers can never deadlock.
    const recovery = this.orchestrator.recoverOrphanedInflightEffects();
    for (const unlockedSessionId of recovery.unlockedCheckpointSessionIds) {
      this.flushQueuedChildReportsIfIdle(unlockedSessionId);
    }

    this.server = serve({
      fetch: this.app.fetch,
      hostname: this.host,
      port: this.requestedPort,
    });

    await new Promise<void>((resolveReady, rejectReady) => {
      this.server!.once("listening", () => resolveReady());
      this.server!.once("error", rejectReady);
    });

    const addr = this.server.address() as AddressInfo;
    this.boundPort = addr.port;

    if (isWildcardBindHost(this.host) && !this.configuredPublicBaseUrl) {
      console.warn(
        `[nous hub] Listening on ${this.host}:${this.boundPort} without publicBaseUrl. For multi-machine LAN deployments, configure hub.publicBaseUrl or NOUS_PUBLIC_BASE_URL (e.g. http://<lan-ip>:${this.boundPort}).`,
      );
    }

    this.wss = new WebSocketServer({ noServer: true });
    this.server.on("upgrade", (req: IncomingMessage, socket, head) => {
      const reqHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
      const fullUrl = new URL(req.url ?? "/", `http://${reqHost ?? `127.0.0.1:${this.boundPort}`}`);
      const urlPath = fullUrl.pathname;

      if (urlPath === "/ws/node") {
        const upgradeAuth =
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        const transportInfo = inspectNodeUpgradeTransport(req);
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.handleNodeSocket(ws, upgradeAuth, transportInfo);
        });
        return;
      }

      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (origin && !this.isOriginAllowed(origin, reqHost)) {
        this.rejectUpgrade(socket, 403, "CORS_ORIGIN_DENIED");
        return;
      }

      if (urlPath === "/ws/ui") {
        const authed = this.isControlRequestAuthorized(
          {
            authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
            cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
          },
          fullUrl.searchParams.get("token"),
        );
        if (!authed) {
          this.rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.handleUiSocket(ws);
        });
        return;
      }

      const browserMatch = /^\/ws\/browser\/([^/]+)\/([^/]+)$/.exec(urlPath);
      if (browserMatch) {
        const authed = this.isControlRequestAuthorized(
          {
            authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
            cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
          },
          fullUrl.searchParams.get("token"),
        );
        if (!authed) {
          this.rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        const nodeId = decodeURIComponent(browserMatch[1]!);
        const profileId = decodeURIComponent(browserMatch[2]!);
        const rawMaxFps = Number(fullUrl.searchParams.get("maxFps") ?? 15);
        const maxFps = Number.isFinite(rawMaxFps) ? Math.max(1, Math.min(30, Math.trunc(rawMaxFps))) : 15;
        const rawMode = fullUrl.searchParams.get("mode")?.trim().toLowerCase();
        const mode: BrowserStreamMode = rawMode === "spectate" ? "spectate" : "interactive";
        const leaseId =
          fullUrl.searchParams.get("lease")?.trim() ||
          fullUrl.searchParams.get("leaseId")?.trim() ||
          undefined;
        const takeoverId =
          fullUrl.searchParams.get("takeover")?.trim() ||
          fullUrl.searchParams.get("takeoverId")?.trim() ||
          undefined;
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          void this.handleBrowserProxySocket(ws, nodeId, profileId, {
            maxFps,
            mode,
            ...(leaseId ? { leaseId } : {}),
            ...(takeoverId ? { takeoverId } : {}),
          });
        });
        return;
      }

      const ptyMatch = /^\/ws\/pty\/([^/]+)\/([^/]+)$/.exec(urlPath);
      if (ptyMatch) {
        const authed = this.isControlRequestAuthorized(
          {
            authorization: typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
            cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
          },
          fullUrl.searchParams.get("token"),
        );
        if (!authed) {
          this.rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        const nodeId = decodeURIComponent(ptyMatch[1]!);
        const name = decodeURIComponent(ptyMatch[2]!);
        const colsRaw = fullUrl.searchParams.get("cols");
        const rowsRaw = fullUrl.searchParams.get("rows");
        const cwdParam = fullUrl.searchParams.get("cwd") ?? undefined;
        const autoStartRaw = fullUrl.searchParams.get("autoStart");
        const cols = colsRaw !== null && Number.isFinite(Number(colsRaw)) ? Number(colsRaw) : undefined;
        const rows = rowsRaw !== null && Number.isFinite(Number(rowsRaw)) ? Number(rowsRaw) : undefined;
        const autoStart = autoStartRaw === "1" || autoStartRaw === "true";
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          void this.handlePtyProxySocket(ws, nodeId, name, { cols, rows, cwd: cwdParam, autoStart });
        });
        return;
      }

      socket.destroy();
    });

    for (const adapter of this.channels.listAdapters()) {
      adapter.hydrateBindings?.(this.orchestrator.listChannelBindingsByChannel(adapter.id));
    }
    this.hydratePausedLeasesFromOpenTakeovers();
    await this.channels.startAll();
    this.outbox.start();
    this.cron.start();
    const sweepIntervalMs = Math.min(30_000, Math.max(1000, Math.floor(this.staleInflightTurnTtlMs / 2)));
    this.staleTurnTimer = setInterval(() => {
      this.orchestrator.reapStaleInflightTurnRuns({
        maxOfflineMs: this.staleInflightTurnTtlMs,
        isNodeConnected: (id) => this.isNodeConnected(id),
      });
    }, sweepIntervalMs);
    this.staleTurnTimer.unref?.();

    const healthIntervalMs =
      this.nodePingIntervalMs > 0
        ? Math.min(this.nodePingIntervalMs, Math.max(50, Math.floor(this.nodeHeartbeatTimeoutMs / 2)))
        : Math.max(50, Math.floor(this.nodeHeartbeatTimeoutMs / 2));
    this.nodeHealthTimer = setInterval(() => {
      const now = Date.now();
      for (const [nodeId, conn] of [...this.nodes.entries()]) {
        if (conn.ws.readyState !== conn.ws.OPEN) {
          this.evictDeadNode(nodeId, conn, `Node ${nodeId} socket is no longer open`);
          continue;
        }
        const idleMs = now - conn.lastSeenAt;
        if (
          (this.nodePingIntervalMs > 0 && conn.missedPongs >= this.nodeMaxMissedPongs) ||
          idleMs > this.nodeHeartbeatTimeoutMs
        ) {
          this.evictDeadNode(
            nodeId,
            conn,
            `Node ${nodeId} unresponsive (missedPongs=${conn.missedPongs}, idleMs=${idleMs})`,
          );
          continue;
        }
        if (
          this.nodePingIntervalMs > 0 &&
          now - conn.lastPingSentAt >= Math.floor(this.nodePingIntervalMs * 0.9)
        ) {
          conn.missedPongs += 1;
          conn.lastPingSentAt = now;
          try {
            conn.ws.ping();
          } catch {
            this.evictDeadNode(nodeId, conn, `Node ${nodeId} ping send failed`);
          }
        }
      }
      this.orchestrator.expireStaleOnlineNodes(
        this.nodeHeartbeatTimeoutMs,
        now,
        (id) => this.nodes.has(id),
      );
    }, healthIntervalMs);
    this.nodeHealthTimer.unref?.();

    if (this.uiPingIntervalMs > 0) {
      this.uiHeartbeatTimer = setInterval(() => {
        for (const ws of [...this.uiClients]) {
          if (ws.readyState !== ws.OPEN) {
            this.uiClients.delete(ws);
            continue;
          }
          if (this.uiClientAlive.get(ws) === false) {
            this.uiClients.delete(ws);
            try {
              ws.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          this.uiClientAlive.set(ws, false);
          try {
            ws.ping();
          } catch {
            this.uiClients.delete(ws);
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
        }
      }, this.uiPingIntervalMs);
      this.uiHeartbeatTimer.unref?.();
    }

    // Shared Infra #2: prune expired artifacts on startup and periodically (default 10m)
    try {
      this.artifacts.pruneExpired();
    } catch {
      // Best-effort startup expiry sweep
    }
    if (this.artifactPruneIntervalMs > 0) {
      this.artifactPruneTimer = setInterval(() => {
        try {
          this.artifacts.pruneExpired();
        } catch {
          // Best-effort periodic expiry sweep
        }
      }, this.artifactPruneIntervalMs);
      this.artifactPruneTimer.unref?.();
    }

    // Part B4 & C: periodic takeover/lock expiry + idle browser lease reclamation (default 60s interval)
    if (this.browserLeaseSweepIntervalMs > 0) {
      this.browserLeaseSweepTimer = setInterval(() => {
        void this.sweepBrowserTakeoversAndLocks()
          .then(() => this.reapIdleBrowserLeases())
          .catch(() => undefined);
      }, this.browserLeaseSweepIntervalMs);
      this.browserLeaseSweepTimer.unref?.();
    }

    this.startedAt = Date.now();
    this.lifecycleRetryAttempts = 0;
    if (this.lifecycleResumeDelayMs > 0) {
      this.lifecycleStartupTimer = setTimeout(() => {
        this.lifecycleStartupTimer = null;
        void this.reconcileAndConsumePendingLifecycleReports().catch(() => undefined);
      }, this.lifecycleResumeDelayMs);
      this.lifecycleStartupTimer.unref?.();
    }

    return {
      host: this.host,
      port: this.boundPort,
      wsNodeUrl: this.wsNodeUrl,
      localWsNodeUrl: this.localWsNodeUrl,
      baseUrl: this.baseUrl,
    };
  }

  public async stop(): Promise<void> {
    if (this.staleTurnTimer) {
      clearInterval(this.staleTurnTimer);
      this.staleTurnTimer = null;
    }
    if (this.nodeHealthTimer) {
      clearInterval(this.nodeHealthTimer);
      this.nodeHealthTimer = null;
    }
    if (this.uiHeartbeatTimer) {
      clearInterval(this.uiHeartbeatTimer);
      this.uiHeartbeatTimer = null;
    }
    if (this.artifactPruneTimer) {
      clearInterval(this.artifactPruneTimer);
      this.artifactPruneTimer = null;
    }
    if (this.browserLeaseSweepTimer) {
      clearInterval(this.browserLeaseSweepTimer);
      this.browserLeaseSweepTimer = null;
    }
    if (this.lifecycleStartupTimer) {
      clearTimeout(this.lifecycleStartupTimer);
      this.lifecycleStartupTimer = null;
    }
    if (this.lifecycleRetryTimer) {
      clearTimeout(this.lifecycleRetryTimer);
      this.lifecycleRetryTimer = null;
    }
    this.cron.stop();
    this.outbox.stop();
    this.unsubscribeBus();
    this.unsubscribeUiEphemeral();
    this.unsubscribeUiDurable();
    this.unsubscribeJobsAutoDismissed();
    this.tools.dispose();
    await this.channels.stopAll();

    for (const ws of this.uiClients) {
      ws.close();
    }
    this.uiClients.clear();

    for (const viewer of [...this.browserViewers.values()]) {
      try {
        viewer.ws.close();
      } catch {
        // ignore
      }
    }
    this.browserViewers.clear();
    this.browserViewersByProfile.clear();
    this.interactiveProfileLocks.clear();
    this.pausedLeases.clear();
    this.doctorSyncInFlight.clear();
    this.takeoverResumeInFlight.clear();
    this.decisionResumeInFlight.clear();
    this.browserLeases.clear();

    for (const set of this.ptyClients.values()) {
      for (const ws of set) ws.close();
    }
    this.ptyClients.clear();

    this.sessionLastCwd.clear();
    this.sessionBriefHashes.clear();

    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Hub shutting down"));
    }
    this.pendingRpcs.clear();

    for (const e of this.ephemeralRunResolvers.values()) {
      clearTimeout(e.timer);
      e.reject(new Error("Hub shutting down"));
    }
    this.ephemeralRunResolvers.clear();

    for (const conn of this.nodes.values()) {
      conn.ws.close();
    }
    this.nodes.clear();

    if (this.wss) {
      await new Promise<void>((r) => this.wss!.close(() => r()));
      this.wss = null;
    }
    if (this.server) {
      await new Promise<void>((r) => this.server!.close(() => r()));
      this.server = null;
    }
    this.coreDb.close();
    for (const dir of this.ephemeralTempDirs.splice(0)) {
      try {
        rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      } catch {
        // Best-effort cleanup of ephemeral :memory: temp directories
      }
    }
  }

  public isNodeConnected(nodeId: string): boolean {
    return this.nodes.has(nodeId);
  }

  /**
   * Builds the session-scoped MCP-over-ACP HTTP server config pointing back to this Hub.
   * Grants access ONLY to this session's controlled MCP endpoint — zero IM/GitHub secrets leave Hub.
   */
  public buildSessionMcpConfig(sessionId: string): McpServerConfig {
    const token = this.tools.signSessionToken(sessionId);
    return {
      type: "http",
      name: "nous-hub",
      url: `${this.baseUrl}/mcp/v1/sessions/${encodeURIComponent(sessionId)}`,
      headers: [{ name: "authorization", value: `Bearer ${token}` }],
    };
  }

  private botKnowledgeTarget(bot: BotRecord | null | undefined): BotKnowledgeTarget | undefined {
    if (!bot) return undefined;
    return {
      botId: bot.id,
      slug: bot.slug,
      name: bot.name,
      homeDir: bot.homeDir,
      enabledSkills: bot.enabledSkills,
      skillPacks: bot.skillPacks,
    };
  }

  private resolveSessionBotTarget(sessionId: string): BotKnowledgeTarget | undefined {
    const sess = this.orchestrator.getSession(sessionId);
    if (!sess) return undefined;
    return this.botKnowledgeTarget(this.orchestrator.getBot(sess.botId));
  }

  /**
   * Mirrors `KnowledgeRegistry.listSkillIndex` per-Bot allowlist rules (`enabledSkills` + `skillPacks`,
   * with legacy/wildcard fallback when both are empty or `"*"` is included).
   */
  private isSkillAllowedForBotTarget(skillName: string, target?: BotKnowledgeTarget): boolean {
    if (!target) return true;
    const enabled = target.enabledSkills ?? [];
    const packs = target.skillPacks ?? [];
    if ((enabled.length === 0 && packs.length === 0) || enabled.includes("*")) {
      return true;
    }
    if (enabled.includes(skillName)) {
      return true;
    }
    for (const pack of packs) {
      if (this.knowledge.readSkillPack(pack).includes(skillName)) {
        return true;
      }
    }
    return false;
  }

  private enrichDraftWithSourceBot(draft: SkillDraft): EnrichedSkillDraft {
    const sess = draft.sourceSession ? this.orchestrator.getSession(draft.sourceSession) : null;
    const bot = sess ? this.orchestrator.getBot(sess.botId) : null;
    return {
      ...draft,
      sourceBotId: bot?.id ?? null,
      sourceBotName: bot?.name ?? null,
      sourceBotSlug: bot?.slug ?? null,
    };
  }

  public async reviewAndApplySkillDraft(params: {
    draftId: string;
    approve: boolean;
    scope?: DraftApprovalScope;
    removeInvariantIds?: string[];
  }): Promise<{
    status: string;
    draft?: EnrichedSkillDraft;
    commitOid?: string;
    relativePath?: string;
    appliedScope?: DraftApprovalScope;
    targetBotSlug?: string | null;
    createdBot?: BotRecord;
    error?: string;
  }> {
    const draft = this.orchestrator.getSkillDraft(params.draftId);
    if (!draft) {
      return { status: "not_found", error: `Unknown skill draft: ${params.draftId}` };
    }
    if (!params.approve) {
      const updated = this.orchestrator.updateSkillDraftStatus(draft.id, "rejected") ?? draft;
      return { status: "rejected", draft: this.enrichDraftWithSourceBot(updated) };
    }

    try {
      const requestedScope =
        params.scope !== undefined ? DraftApprovalScopeSchema.parse(params.scope) : undefined;

      let appliedScope: DraftApprovalScope | undefined;
      let targetBotSlug: string | null = null;

      if (draft.kind === "skill" || draft.kind === "invariant") {
        const effectiveScope: DraftApprovalScope = requestedScope ?? "bot";
        if (effectiveScope === "bot") {
          const sourceSess = draft.sourceSession
            ? this.orchestrator.getSession(draft.sourceSession)
            : null;
          const sourceBot = sourceSess ? this.orchestrator.getBot(sourceSess.botId) : null;
          if (sourceBot?.slug) {
            targetBotSlug = sourceBot.slug;
            appliedScope = "bot";
          } else {
            // Source session or bot was deleted; safely fall back to global scope
            targetBotSlug = null;
            appliedScope = "global";
          }
        } else {
          targetBotSlug = null;
          appliedScope = "global";
        }
      }

      const applied = await this.knowledge.applyApprovedDraft(draft, {
        removeInvariantIds: params.removeInvariantIds,
        ...(targetBotSlug ? { targetBotSlug } : {}),
      });

      let createdBot: BotRecord | undefined;
      if (draft.kind === "bot_blueprint" && applied.botBlueprint) {
        const bp = applied.botBlueprint;
        targetBotSlug = bp.slug;
        appliedScope = "bot";
        const existingBot =
          this.orchestrator.getBotByNameOrId(bp.name) ?? this.orchestrator.getBotByNameOrId(bp.slug);
        if (existingBot) {
          createdBot = existingBot;
        } else {
          const allNodes = this.orchestrator.listNodes();
          const defaultNode =
            (bp.defaultNodeId ? this.orchestrator.getNode(bp.defaultNodeId) : null) ??
            allNodes.find((n) => n.status === "online") ??
            allNodes[0];
          if (defaultNode) {
            createdBot = this.orchestrator.createBot({
              name: bp.name,
              slug: bp.slug,
              defaultNodeId: defaultNode.id,
              defaultProvider:
                bp.defaultProvider ?? defaultNode.capabilities.acpProviders[0] ?? "codex-acp",
              defaultModel: bp.defaultModel ?? "default",
              defaultEffort: bp.defaultEffort ?? "medium",
              permissionPolicy: bp.permissionPolicy ?? "L1",
              maxDelegationDepth: bp.maxDelegationDepth,
              tokenBudgetPerRoot: bp.tokenBudgetPerRoot,
              homeDir: this.knowledge.getBotKnowledgeDir(bp.slug),
              enabledSkills: bp.enabledSkills ?? [],
              skillPacks: bp.skillPacks ?? [],
            });
          }
        }
      }

      const updated = this.orchestrator.updateSkillDraftStatus(draft.id, "applied") ?? draft;
      return {
        status: "applied",
        draft: this.enrichDraftWithSourceBot(updated),
        commitOid: applied.commitOid,
        relativePath: applied.relativePath,
        ...(appliedScope ? { appliedScope } : {}),
        targetBotSlug,
        ...(createdBot ? { createdBot } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "validation_failed", draft: this.enrichDraftWithSourceBot(draft), error: msg };
    }
  }

  private resolveProjectByIdOrName(ref: string): ProjectRecord | null {
    const trimmed = ref.trim();
    if (!trimmed) return null;
    return (
      this.orchestrator.getProject(trimmed) ??
      this.orchestrator.listProjects().find((p) => p.name === trimmed) ??
      null
    );
  }

  /**
   * Shared Project/Worktree provisioning helper used by:
   * - `POST /api/v1/projects/:id/sessions`
   * - `POST /api/v1/workstreams/:id/sessions`
   * - `nous_bot_delegate` and `nous_bot_delegate_batch`
   */
  private async provisionProjectWorktree(params: {
    project: ProjectRecord;
    mode: "new_worktree" | "existing_worktree" | "main_checkout";
    workstreamId?: string | null;
    branch?: string;
    baseRef?: string;
    worktreePath?: string;
    titleHint?: string;
  }): Promise<{
    worktreeId: string;
    worktreePath: string;
    branchName: string;
    worktreeRecord?: WorktreeRecord;
    worktreeInfo?: Record<string, unknown>;
  }> {
    const { project, mode } = params;
    const node = this.orchestrator.getNode(project.nodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${project.nodeId}`);
    }

    if (mode === "new_worktree") {
      if (!this.isNodeConnected(project.nodeId)) {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${project.nodeId}" is offline; cannot create worktree.`,
        );
      }
      const branch =
        params.branch?.trim() ||
        `nous/${slugifyBranchSegment(params.titleHint ?? "thread")}-${randomUUID().slice(0, 6)}`;
      const baseRef = params.baseRef?.trim() || project.defaultBranch;
      let targetWorktreePath = params.worktreePath?.trim();
      if (!targetWorktreePath) {
        const parentDir = dirnameRemotePath(node.platform, project.repoPath);
        const wtFolder = `${slugifyBranchSegment(project.name)}-${slugifyBranchSegment(branch)}`;
        if (isUnderRemoteRoot(node.platform, parentDir, node.allowedRoots)) {
          targetWorktreePath = joinRemotePath(node.platform, parentDir, ".nous-worktrees", wtFolder);
        } else {
          targetWorktreePath = joinRemotePath(node.platform, project.repoPath, ".nous-worktrees", wtFolder);
        }
      } else if (!isUnderRemoteRoot(node.platform, targetWorktreePath, node.allowedRoots)) {
        throw new GuardrailError(
          "PATH_OUTSIDE_ALLOWED_ROOTS",
          `Worktree path "${targetWorktreePath}" is outside allowedRoots for node "${node.id}".`,
        );
      }

      const created = await this.callNodeRpc<{
        worktreePath: string;
        branch: string;
        headOid: string;
        cowStrategy: string;
        copiedIncludes: string[];
      }>(
        project.nodeId,
        "worktree.create",
        {
          repoPath: project.repoPath,
          worktreePath: targetWorktreePath,
          branch,
          baseRef,
        },
        { priority: "normal", timeoutMs: 120_000 },
      );

      const cowStrategy: CowStrategy =
        created.cowStrategy === "apfs" || created.cowStrategy === "reflink"
          ? created.cowStrategy
          : "none";

      const record = this.orchestrator.recordWorktree({
        nodeId: project.nodeId,
        projectId: project.id,
        workstreamId: params.workstreamId ?? null,
        repoPath: project.repoPath,
        worktreePath: created.worktreePath,
        branch: created.branch,
        baseRef,
        cowStrategy,
        status: "active",
      });

      return {
        worktreeId: record.id,
        worktreePath: created.worktreePath,
        branchName: created.branch,
        worktreeRecord: record,
        worktreeInfo: { ...created, id: record.id },
      };
    }

    if (mode === "existing_worktree") {
      let targetPath = params.worktreePath?.trim();
      let matchedLedger: WorktreeRecord | undefined;

      if (!targetPath && params.workstreamId) {
        const activeLedger = this.orchestrator.listWorktrees({
          workstreamId: params.workstreamId,
          projectId: project.id,
          status: "active",
        });
        const requestedBranch = params.branch?.trim();
        matchedLedger =
          (requestedBranch ? activeLedger.find((w) => w.branch === requestedBranch) : undefined) ??
          activeLedger[0];
        if (matchedLedger) {
          targetPath = matchedLedger.worktreePath;
        }
      }

      if (!targetPath) {
        throw new GuardrailError(
          "MISSING_WORKTREE_PATH",
          "worktreePath is required for existing_worktree mode",
        );
      }
      if (!isUnderRemoteRoot(node.platform, targetPath, node.allowedRoots)) {
        throw new GuardrailError(
          "PATH_OUTSIDE_ALLOWED_ROOTS",
          `Worktree path "${targetPath}" is outside allowedRoots for node "${node.id}".`,
        );
      }

      let branchName = params.branch?.trim() || matchedLedger?.branch || project.defaultBranch;
      const baseRef = params.baseRef?.trim() || matchedLedger?.baseRef || project.defaultBranch;

      if (this.isNodeConnected(project.nodeId)) {
        const liveStatus = await this.callNodeRpc<{ branch?: string; headOid?: string }>(
          project.nodeId,
          "worktree.status",
          { worktreePath: targetPath, repoPath: project.repoPath, baseRef },
          { priority: "normal", timeoutMs: 10_000 },
        ).catch(() => null);
        if (liveStatus?.branch) {
          branchName = liveStatus.branch;
        }
      }

      const isMainCheckoutPath =
        normalizeRemotePath(node.platform, targetPath) ===
        normalizeRemotePath(node.platform, project.repoPath);

      if (!isMainCheckoutPath) {
        const record = this.orchestrator.recordWorktree({
          ...(matchedLedger ? { id: matchedLedger.id } : {}),
          nodeId: project.nodeId,
          projectId: project.id,
          workstreamId: params.workstreamId ?? matchedLedger?.workstreamId ?? null,
          repoPath: project.repoPath,
          worktreePath: targetPath,
          branch: branchName,
          baseRef,
          cowStrategy: matchedLedger?.cowStrategy ?? "none",
          status: "active",
        });
        return {
          worktreeId: record.id,
          worktreePath: targetPath,
          branchName,
          worktreeRecord: record,
          worktreeInfo: { ...record },
        };
      }

      return {
        worktreeId: `wt_main_${project.id}`,
        worktreePath: targetPath,
        branchName,
      };
    }

    // mode === "main_checkout"
    let branchName = params.branch?.trim() || project.defaultBranch;
    if (this.isNodeConnected(project.nodeId)) {
      const liveStatus = await this.callNodeRpc<{ branch?: string }>(
        project.nodeId,
        "worktree.status",
        { worktreePath: project.repoPath },
        { priority: "normal", timeoutMs: 10_000 },
      ).catch(() => null);
      if (liveStatus?.branch) {
        branchName = liveStatus.branch;
      }
    }
    return {
      worktreeId: `wt_main_${project.id}`,
      worktreePath: project.repoPath,
      branchName,
    };
  }

  /**
   * Builds dynamic `## Active Workstream Context` appended to the turn system prompt
   * ONLY when the session is bound to an `active` workstream. Returns `""` (0 bytes)
   * for unbound sessions or `archived` workstreams.
   */
  public buildActiveWorkstreamContext(sess: SessionRecord): string {
    if (!sess.workstreamId) return "";
    const ws = this.orchestrator.getWorkstream(sess.workstreamId);
    if (!ws || ws.status !== "active") return "";

    const coordBot = ws.coordinatorBotId ? this.orchestrator.getBot(ws.coordinatorBotId) : null;
    const botsById = new Map(this.orchestrator.listBots().map((b) => [b.id, b]));
    const projectsById = new Map(this.orchestrator.listProjects().map((p) => [p.id, p]));

    const activeWorktrees = this.orchestrator.listWorktrees({
      workstreamId: ws.id,
      status: "active",
    });
    const wsSessions = this.orchestrator
      .listSessionsByWorkstream(ws.id)
      .filter((s) => !s.archived && s.status !== "closed")
      .slice(0, 20);
    const docs = this.orchestrator.listWorkstreamDocs(ws.id);

    const lines: string[] = [
      "## Active Workstream Context",
      `- Workstream: ${ws.title} (id: \`${ws.id}\`)`,
      ws.coordinatorBotId
        ? `- Coordinator Bot: ${coordBot ? `${coordBot.name} (\`${coordBot.id}\`)` : `\`${ws.coordinatorBotId}\``} — single-writer for brief & docs via MCP`
        : "- Coordinator Bot: _(unassigned; any L1 Bot may update brief & docs)_",
      ...(ws.tags.length > 0 ? [`- Tags: ${ws.tags.join(", ")}`] : []),
      `- Current Session Mode: \`${sess.contextMode}\`${sess.stageTag ? ` | Stage: \`${sess.stageTag}\`` : ""}`,
      "",
      "### Active Worktrees",
    ];

    if (activeWorktrees.length === 0) {
      lines.push("- _(none)_");
    } else {
      lines.push("| Node | Project | Branch | Base | Worktree Path |");
      lines.push("| --- | --- | --- | --- | --- |");
      for (const wt of activeWorktrees) {
        const projLabel = wt.projectId
          ? (projectsById.get(wt.projectId)?.name ?? wt.projectId)
          : "-";
        lines.push(
          `| ${wt.nodeId} | ${projLabel} | \`${wt.branch}\` | \`${wt.baseRef || "-"}\` | \`${wt.worktreePath}\` |`,
        );
      }
    }

    lines.push("", "### Active Sessions");
    if (wsSessions.length === 0) {
      lines.push("- _(none)_");
    } else {
      for (const s of wsSessions) {
        const bName = botsById.get(s.botId)?.name ?? s.botId;
        const selfMarker = s.id === sess.id ? " _(current)_" : "";
        lines.push(
          `- \`${s.id}\`${selfMarker} | bot=${bName} | stage=${s.stageTag ?? "-"} | status=${s.status} | branch=${s.branchName ?? "-"}`,
        );
      }
    }

    lines.push("", "### On-Demand Docs (call `nous_workstream_read_doc` with `slug`)");
    if (docs.length === 0) {
      lines.push("- _(none)_");
    } else {
      for (const d of docs) {
        lines.push(`- \`${d.slug}\` — ${d.title} (${d.byteSize} bytes)`);
      }
    }

    lines.push("", "### Shared Brief");
    if (sess.contextMode === "minimal") {
      const excerpt = extractMinimalBriefExcerpt(ws.briefMd, 600);
      lines.push(excerpt || "_(empty)_");
      lines.push(
        "",
        "_(Minimal context mode active for independent perspective. Call `nous_workstream_get` for the full brief or `nous_workstream_read_doc` for specific documents on demand.)_",
      );
    } else {
      lines.push(ws.briefMd.trim() || "_(empty)_");
    }

    return lines.join("\n");
  }

  /**
   * Enforces workstream existence, active (non-archived) status, and the strict single-writer rule
   * for `briefMd` updates (`nous_workstream_update_brief`).
   */
  private resolveWritableWorkstreamForMcp(
    callerSessionId: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord } {
    const callerSess = this.orchestrator.getSession(callerSessionId);
    if (!callerSess) {
      throw new Error(`SESSION_NOT_FOUND: ${callerSessionId}`);
    }
    const wsId = requestedWorkstreamId?.trim() || callerSess.workstreamId;
    if (!wsId) {
      throw new Error(
        "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
      );
    }
    const ws = this.orchestrator.getWorkstream(wsId);
    if (!ws) {
      throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
    }
    if (ws.status === "archived") {
      throw new Error(
        `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived and read-only. Reopen it first before editing.`,
      );
    }
    if (ws.coordinatorBotId && callerSess.botId !== ws.coordinatorBotId) {
      const coordBot = this.orchestrator.getBot(ws.coordinatorBotId);
      const coordLabel = coordBot ? `${coordBot.name} (${coordBot.id})` : ws.coordinatorBotId;
      throw new Error(
        `WORKSTREAM_SINGLE_WRITER_VIOLATION: Workstream "${ws.title}" (${ws.id}) is coordinated by Bot ${coordLabel}. Only the coordinator Bot (or human via REST/UI) can modify briefMd. Report your proposed brief updates back to the coordinator Bot instead.`,
      );
    }
    if (!ws.coordinatorBotId && callerSess.workstreamId !== ws.id) {
      throw new Error(
        `WORKSTREAM_NOT_BOUND: Session ${callerSess.id} is not bound to workstream ${ws.id}.`,
      );
    }
    return { callerSess, ws };
  }

  /**
   * Multi-bot workstream document write guard (`nous_workstream_write_doc`):
   * - Allows ANY L1+ bot bound to the active workstream (or its coordinatorBotId) to create/update docs.
   * - Prevents participating bots from clobbering another bot's doc (`DOC_OWNED_BY_ANOTHER_BOT`),
   *   while the coordinator Bot can still manage all docs in the workstream.
   */
  private resolveWorkstreamForDocWriteMcp(
    callerSessionId: string,
    slug: string,
    requestedWorkstreamId?: string,
  ): { callerSess: SessionRecord; ws: WorkstreamRecord; existingDoc: WorkstreamDoc | null } {
    const callerSess = this.orchestrator.getSession(callerSessionId);
    if (!callerSess) {
      throw new Error(`SESSION_NOT_FOUND: ${callerSessionId}`);
    }
    const wsId = requestedWorkstreamId?.trim() || callerSess.workstreamId;
    if (!wsId) {
      throw new Error(
        "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
      );
    }
    const ws = this.orchestrator.getWorkstream(wsId);
    if (!ws) {
      throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
    }
    if (ws.status === "archived") {
      throw new Error(
        `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived and read-only. Reopen it first before editing.`,
      );
    }
    const isCoordinator = Boolean(ws.coordinatorBotId && callerSess.botId === ws.coordinatorBotId);
    const isBoundParticipant = callerSess.workstreamId === ws.id;
    if (!isCoordinator && !isBoundParticipant) {
      throw new Error(
        `WORKSTREAM_NOT_BOUND: Session "${callerSess.id}" is not bound to workstream "${ws.title}" (${ws.id}). Only bound participating L1+ Bots or the coordinator Bot can write workstream_docs.`,
      );
    }
    const existingDoc = this.orchestrator.getWorkstreamDoc(ws.id, slug);
    if (
      existingDoc &&
      !isCoordinator &&
      existingDoc.authorBotId !== callerSess.botId
    ) {
      const ownerLabel = existingDoc.authorBotId
        ? (() => {
            const ownerBot = this.orchestrator.getBot(existingDoc.authorBotId);
            return ownerBot
              ? `Bot ${ownerBot.name} (${ownerBot.id})`
              : `Bot ${existingDoc.authorBotId}`;
          })()
        : "Human Owner";
      throw new Error(
        `DOC_OWNED_BY_ANOTHER_BOT: Document "${slug}" in workstream "${ws.title}" is owned by ${ownerLabel}. Choose a distinct slug for your document or ask the author/coordinator Bot to update it.`,
      );
    }
    return { callerSess, ws, existingDoc };
  }

  private isReadOnlyOrNonOwnerSession(sessionId: string): boolean {
    return this.orchestrator.isReadOnlyOrNonOwnerSession(sessionId);
  }

  private isSessionSelfOrDescendant(ancestorId: string, target: SessionRecord): boolean {
    if (target.id === ancestorId) return true;
    const visited = new Set<string>([target.id]);
    let currentParentId = target.parentSessionId;
    while (currentParentId) {
      if (currentParentId === ancestorId) return true;
      if (visited.has(currentParentId)) break;
      visited.add(currentParentId);
      const parent = this.orchestrator.getSession(currentParentId);
      if (!parent) break;
      currentParentId = parent.parentSessionId;
    }
    return false;
  }

  private resolveAllowedRepoFilesRoots(
    node: NodeRecord,
    cwd: string,
  ): { allowed: boolean; baseRoots?: string[] } {
    if (!isPathPlatformCompatible(node.platform, cwd)) {
      return { allowed: false };
    }
    if (node.allowedRoots.length > 0) {
      return { allowed: isUnderRemoteRoot(node.platform, cwd, node.allowedRoots) };
    }
    // Fail-closed when allowedRoots is empty: never allow arbitrary filesystem reads.
    // Permit only paths under a registered project repoPath, registered non-cleaned worktree,
    // or active session worktreePath/cwd on this node — and return the matched base roots so
    // NodeAgent / repo-files enforces canonical realpathSync containment against symlink escapes.
    const knownRoots: string[] = [];
    for (const project of this.orchestrator.listProjects()) {
      if (project.nodeId === node.id && project.repoPath.trim()) {
        knownRoots.push(project.repoPath);
      }
    }
    for (const wt of this.orchestrator.listWorktrees()) {
      if (wt.nodeId === node.id && wt.status !== "cleaned" && wt.worktreePath.trim()) {
        knownRoots.push(wt.worktreePath);
      }
    }
    for (const sess of this.orchestrator.listSessions()) {
      if (sess.nodeId !== node.id || sess.archived || sess.status === "closed") continue;
      if (sess.worktreePath?.trim()) {
        knownRoots.push(sess.worktreePath);
      }
      const lastCwd = this.sessionLastCwd.get(sess.id);
      if (lastCwd?.trim()) {
        knownRoots.push(lastCwd);
      }
    }
    if (knownRoots.length === 0) {
      return { allowed: false };
    }
    const matchedRoots: string[] = [];
    const seen = new Set<string>();
    for (const root of knownRoots) {
      if (!isUnderRemoteRoot(node.platform, cwd, [root])) continue;
      const norm = normalizeRemotePath(node.platform, root);
      const dedupeKey = node.platform === "win32" ? norm.toLowerCase() : norm;
      if (norm && !seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        matchedRoots.push(norm);
      }
    }
    if (matchedRoots.length === 0) {
      return { allowed: false };
    }
    return { allowed: true, baseRoots: matchedRoots };
  }

  private async probeWorktreeHealth(wt: WorktreeRecord): Promise<WorkstreamWorktreeHealth> {
    const nodeOnline = this.isNodeConnected(wt.nodeId);
    if (wt.status === "cleaned") {
      return {
        worktree: wt,
        nodeOnline,
        safeToRemove: true,
      };
    }
    if (!nodeOnline) {
      return {
        worktree: wt,
        nodeOnline: false,
        safeToRemove: false,
        warning: `Node "${wt.nodeId}" is offline; cannot verify Git working tree or merge status.`,
      };
    }

    try {
      const status = await this.callNodeRpc<WorktreeStatus>(
        wt.nodeId,
        "worktree.status",
        {
          worktreePath: wt.worktreePath,
          repoPath: wt.repoPath,
          ...(wt.baseRef ? { baseRef: wt.baseRef } : {}),
        },
        { priority: "normal", timeoutMs: 15_000 },
      );

      if (status.exists === false) {
        return {
          worktree: wt,
          nodeOnline: true,
          status,
          safeToRemove: true,
          warning: "Worktree directory no longer exists on disk (safe to clean up ledger entry).",
        };
      }

      const warnings: string[] = [];
      const branchLabel = status.branch || wt.branch || "HEAD";
      const isDirty =
        !status.clean ||
        status.stagedCount > 0 ||
        status.unstagedCount > 0 ||
        status.untrackedCount > 0;
      if (isDirty) {
        warnings.push(
          `Uncommitted changes (${status.stagedCount} staged, ${status.unstagedCount} unstaged, ${status.untrackedCount} untracked)`,
        );
      }

      // Fail-closed merge verification: missing or unresolvable baseRef MUST require force confirmation
      const baseRefTrimmed = wt.baseRef?.trim() ?? "";
      if (!baseRefTrimmed) {
        warnings.push(
          `Base ref is missing for branch "${branchLabel}"; cannot verify merge status (requires force confirmation)`,
        );
      } else if (status.mergedIntoBase === undefined) {
        warnings.push(
          `Base ref "${baseRefTrimmed}" could not be resolved to verify merge status for branch "${branchLabel}" (requires force confirmation)`,
        );
      } else if (status.mergedIntoBase === false || (status.aheadOfBase ?? 0) > 0) {
        const aheadOfBase = typeof status.aheadOfBase === "number" ? status.aheadOfBase : 0;
        warnings.push(
          aheadOfBase > 0
            ? `Unmerged commits on branch "${branchLabel}" (${aheadOfBase} commit(s) ahead of ${baseRefTrimmed})`
            : `Branch "${branchLabel}" is not merged into ${baseRefTrimmed}`,
        );
      }

      if (typeof status.ahead === "number" && status.ahead > 0) {
        warnings.push(
          `Unpushed commits on branch "${branchLabel}" (${status.ahead} commit(s) ahead of upstream)`,
        );
      }

      const safeToRemove =
        warnings.length === 0 &&
        Boolean(baseRefTrimmed) &&
        status.mergedIntoBase === true &&
        status.clean &&
        (status.aheadOfBase ?? 0) === 0 &&
        (status.ahead ?? 0) === 0;

      return {
        worktree: wt,
        nodeOnline: true,
        status,
        safeToRemove,
        ...(warnings.length > 0 ? { warning: warnings.join("; ") } : {}),
      };
    } catch (err) {
      const error = err instanceof Error ? err.message : String(err);
      return {
        worktree: wt,
        nodeOnline: true,
        safeToRemove: false,
        error,
        warning: `Failed to inspect worktree status on node "${wt.nodeId}": ${error}`,
      };
    }
  }

  private buildSuggestedClosureSummary(
    ws: WorkstreamRecord,
    docs: WorkstreamDocSummary[],
    sessions: SessionRecord[],
    worktreeHealths: WorkstreamWorktreeHealth[],
  ): string {
    const botsById = new Map(this.orchestrator.listBots().map((b) => [b.id, b]));
    const sections: string[] = [`# ${ws.title}`];

    if (ws.tags.length > 0) {
      sections.push(`Tags: ${ws.tags.join(", ")}`);
    }

    const briefTrimmed = ws.briefMd.trim();
    if (briefTrimmed) {
      const briefSnippet =
        briefTrimmed.length > 3200 ? `${briefTrimmed.slice(0, 3200).trimEnd()}\n…` : briefTrimmed;
      sections.push(`## Brief\n${briefSnippet}`);
    }

    if (docs.length > 0) {
      sections.push(
        `## Documents (${docs.length})\n` +
          docs.map((d) => `- \`${d.slug}\`: ${d.title} (${d.byteSize} bytes)`).join("\n"),
      );
    }

    if (sessions.length > 0) {
      sections.push(
        `## Sessions (${sessions.length})\n` +
          sessions
            .slice(0, 30)
            .map((s) => {
              const botName = botsById.get(s.botId)?.name ?? s.botId;
              const label = s.title ?? s.id;
              const stage = s.stageTag ? ` [${s.stageTag}]` : "";
              const branch = s.branchName ? `, branch=${s.branchName}` : "";
              return `- ${label}${stage} — bot=${botName}, status=${s.status}, turns=${s.turnCount}${branch}`;
            })
            .join("\n"),
      );
    }

    if (worktreeHealths.length > 0) {
      sections.push(
        `## Worktrees (${worktreeHealths.length})\n` +
          worktreeHealths
            .map((h) => {
              const wt = h.worktree;
              const state =
                wt.status === "cleaned"
                  ? "cleaned"
                  : h.safeToRemove
                    ? "clean/merged"
                    : (h.warning ?? h.error ?? "needs review");
              return `- \`${wt.branch}\` @ ${wt.nodeId} (\`${wt.worktreePath}\`) — ${state}`;
            })
            .join("\n"),
      );
    }

    return truncateToUtf8Bytes(
      sanitizeTextForClosure(sections.join("\n\n")),
      WORKSTREAM_CLOSURE_MAX_BYTES,
    );
  }

  private buildWorkstreamClosureReport(ws: WorkstreamRecord): {
    closureSummary: string;
    suggestedDrafts: SuggestedWorkstreamDraft[];
    sources: { docCount: number; sessionCount: number; worktreeCount: number };
  } {
    const botsById = new Map(this.orchestrator.listBots().map((b) => [b.id, b]));
    const docSummaries = this.orchestrator.listWorkstreamDocs(ws.id);
    const fullDocs: WorkstreamDoc[] = [];
    for (const ds of docSummaries.slice(0, 20)) {
      const full = this.orchestrator.getWorkstreamDoc(ws.id, ds.slug);
      if (full) fullDocs.push(full);
    }
    const sessions = this.orchestrator.listSessionsByWorkstream(ws.id);
    const worktrees = this.orchestrator.listWorktrees({ workstreamId: ws.id });

    // Extract latest assistant_final conclusions and explicit `## Friction` entries per session
    const sessionConclusions: Array<{
      session: SessionRecord;
      botName: string;
      conclusion: string;
    }> = [];
    const extractedPitfalls: string[] = [];
    const suggestedDrafts: SuggestedWorkstreamDraft[] = [];
    const seenDraftTitles = new Set<string>();

    const pushDraftCandidate = (candidate: SuggestedWorkstreamDraft) => {
      const key = candidate.title.trim().toLowerCase();
      if (!key || seenDraftTitles.has(key) || suggestedDrafts.length >= 6) return;
      seenDraftTitles.add(key);
      suggestedDrafts.push({
        ...candidate,
        title: sanitizeTextForClosure(candidate.title).slice(0, 140),
        summary: sanitizeTextForClosure(candidate.summary).slice(0, 300),
        contentMd: sanitizeTextForClosure(candidate.contentMd).slice(0, 6000),
      });
    };

    for (const s of sessions.slice(0, 30)) {
      const botName = botsById.get(s.botId)?.name ?? s.botId;
      const evs = this.orchestrator.listSessionEvents(s.id, { tail: 40 });
      let latestFinal = "";
      for (let i = evs.length - 1; i >= 0; i -= 1) {
        const ev = evs[i]!;
        if (ev.kind === "assistant_final") {
          const text = String((ev.payload as { finalText?: unknown } | undefined)?.finalText ?? "").trim();
          if (text && !isSilentNoReply(text)) {
            if (!latestFinal) latestFinal = text;
            if (hasExplicitFrictionHeading(text)) {
              const entries = extractFrictionEntries(text, s.id);
              for (const entry of entries) {
                const distilled = distillSkillDraftFromFriction(entry);
                const summaryParts = [
                  entry.symptom ? `症状: ${entry.symptom}` : "",
                  entry.rootCause ? `根因: ${entry.rootCause}` : "",
                  entry.fix ? `解法: ${entry.fix}` : "",
                ].filter(Boolean);
                const cleanLine = sanitizeTextForClosure(
                  summaryParts.join("；").replace(/\s+/g, " ").trim(),
                ).slice(0, 260);
                if (cleanLine) {
                  extractedPitfalls.push(
                    `- [${botName}] **${sanitizeTextForClosure(distilled.title)}**: ${cleanLine}`,
                  );
                }
                pushDraftCandidate({
                  title: distilled.title,
                  summary: cleanLine || distilled.title,
                  contentMd: distilled.contentMd,
                  targetScope: "bot",
                  kind: distilled.kind === "invariant" ? "invariant" : "skill",
                  sourceSessionId: entry.sourceSessionId,
                });
              }
            }
          }
        }
      }

      if (latestFinal) {
        const excerpt = extractFirstNonHeadingParagraph(latestFinal, 280) ?? latestFinal.slice(0, 280);
        sessionConclusions.push({
          session: s,
          botName,
          conclusion: sanitizeTextForClosure(excerpt),
        });
      }
    }

    // 1. ## 最终方案
    const finalPlanLines: string[] = [];
    const briefTrimmed = sanitizeTextForClosure(ws.briefMd.trim());
    if (briefTrimmed) {
      const briefOverview = extractFirstNonHeadingParagraph(briefTrimmed, 400);
      if (briefOverview) {
        finalPlanLines.push(`- **需求背景与目标**：${briefOverview}`);
      }
    }
    if (sessionConclusions.length > 0) {
      for (const item of sessionConclusions.slice(0, 10)) {
        const stage = item.session.stageTag ? ` [${item.session.stageTag}]` : "";
        const branch = item.session.branchName ? ` (\`${item.session.branchName}\`)` : "";
        finalPlanLines.push(`- **${item.botName}**${stage}${branch}：${item.conclusion}`);
      }
    } else if (sessions.length > 0) {
      for (const s of sessions.slice(0, 8)) {
        const botName = botsById.get(s.botId)?.name ?? s.botId;
        const stage = s.stageTag ? ` [${s.stageTag}]` : "";
        finalPlanLines.push(`- **${botName}**${stage}：${sanitizeTextForClosure(s.title ?? s.id)}（${s.status}, ${s.turnCount} turns）`);
      }
    }
    if (worktrees.length > 0) {
      finalPlanLines.push(
        `- **关联代码分支**：${worktrees
          .slice(0, 10)
          .map((wt) => `\`${wt.branch}\` @ ${wt.nodeId}`)
          .join("、")}`,
      );
    }
    if (finalPlanLines.length === 0) {
      finalPlanLines.push(`- 需求「${sanitizeTextForClosure(ws.title)}」已完成收口，待归档沉淀。`);
    }

    // 2. ## 关键拍板
    const decisionLines: string[] = [];
    if (briefTrimmed) {
      const briefBullets = briefTrimmed
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^[-*+]\s+/.test(l) || /^\d+\.\s+/.test(l))
        .slice(0, 8);
      for (const bullet of briefBullets) {
        decisionLines.push(bullet.startsWith("-") ? bullet : `- ${bullet.replace(/^(?:[*+]|\d+\.)\s+/, "")}`);
      }
    }
    for (const doc of fullDocs.slice(0, 10)) {
      const authorName = doc.authorBotId ? (botsById.get(doc.authorBotId)?.name ?? doc.authorBotId) : null;
      const authorSuffix = authorName ? ` (by ${authorName})` : "";
      const summary = extractFirstNonHeadingParagraph(sanitizeTextForClosure(doc.contentMd), 180);
      decisionLines.push(
        `- **文档 \`${doc.slug}\` · ${sanitizeTextForClosure(doc.title)}**${authorSuffix}${summary ? `：${summary}` : ""}`,
      );

      // Extract pitfall/gotcha lines from docs too
      const docPitfalls = doc.contentMd
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter((l) => /^[-*+]\s+/.test(l) && /(?:踩坑|注意|教训|避坑|坑|gotcha|pitfall|workaround|caveat|invariant|坑点)/i.test(l))
        .slice(0, 3);
      for (const pf of docPitfalls) {
        extractedPitfalls.push(`- [doc:${doc.slug}] ${sanitizeTextForClosure(pf.replace(/^[-*+]\s+/, ""))}`);
      }

      // Suggest reusable doc as a candidate Skill draft if substantial
      if (doc.contentMd.trim().length >= 40) {
        const docSummary = summary ?? doc.title;
        pushDraftCandidate({
          title: `${ws.title}: ${doc.title}`,
          summary: docSummary,
          contentMd: [
            `# ${doc.title}`,
            "",
            `> Distilled from workstream \`${ws.id}\` document \`${doc.slug}\`.`,
            "",
            doc.contentMd.trim().slice(0, 4000),
          ].join("\n"),
          targetScope: "bot",
          kind: "skill",
        });
      }
    }
    if (decisionLines.length === 0) {
      decisionLines.push("- 需求共享契约与阶段文档无额外待决变更，按终版方案收口。");
    }

    // 3. ## 踩坑与可复用结论
    const pitfallLines = extractedPitfalls.slice(0, 12);
    if (pitfallLines.length === 0) {
      pitfallLines.push(
        "- 本次需求未记录显式 `## Friction` 异常项；可按需将关键契约与文档沉淀为团队 Skill。",
      );
    }

    // If no draft candidates were extracted from friction or docs, synthesize 1 summary candidate when brief/conclusions exist
    if (suggestedDrafts.length === 0 && (briefTrimmed.length > 0 || sessionConclusions.length > 0)) {
      pushDraftCandidate({
        title: `${ws.title} 实践总结`,
        summary: finalPlanLines[0]?.replace(/^-\s*/, "") ?? ws.title,
        contentMd: [
          `# ${ws.title} 实践总结`,
          "",
          "## 最终方案",
          ...finalPlanLines,
          "",
          "## 关键拍板",
          ...decisionLines,
        ].join("\n"),
        targetScope: "bot",
        kind: "skill",
      });
    }

    const rawSummary = [
      `# ${sanitizeTextForClosure(ws.title)} — 结项总结`,
      ws.tags.length > 0 ? `Tags: ${ws.tags.map((t) => sanitizeTextForClosure(t)).join(", ")}` : "",
      `## 最终方案\n${finalPlanLines.join("\n")}`,
      `## 关键拍板\n${decisionLines.join("\n")}`,
      `## 踩坑与可复用结论\n${pitfallLines.join("\n")}`,
    ]
      .filter(Boolean)
      .join("\n\n");

    const closureSummary = truncateToUtf8Bytes(
      sanitizeTextForClosure(rawSummary),
      WORKSTREAM_CLOSURE_MAX_BYTES,
    );

    return {
      closureSummary,
      suggestedDrafts,
      sources: {
        docCount: docSummaries.length,
        sessionCount: sessions.length,
        worktreeCount: worktrees.length,
      },
    };
  }

  private async runCoordinatorClosureSynthesis(
    workstream: WorkstreamRecord,
    deterministicReport: {
      closureSummary: string;
      suggestedDrafts: SuggestedWorkstreamDraft[];
      sources: { docCount: number; sessionCount: number; worktreeCount: number };
    },
  ): Promise<{
    closureSummary: string;
    usedBotCoordinator: boolean;
    fallbackReason: string | null;
    note?: string;
  }> {
    const coordBot = workstream.coordinatorBotId
      ? this.orchestrator.getBot(workstream.coordinatorBotId)
      : null;
    if (!coordBot) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: "Workstream has no coordinator Bot assigned.",
      };
    }

    const prompt = [
      `请基于以下需求「${sanitizeTextForClosure(workstream.title)}」的本地汇总信息，提炼一份精炼、准确、可直接写入冷检索索引的结项总结（Markdown）。`,
      "要求：",
      "1. 严格保留三个二级标题：`## 最终方案`、`## 关键拍板`、`## 踩坑与可复用结论`；",
      "2. 不要编造未出现的事实，不要执行任何写操作，不要包含任何密钥/Token/凭据；",
      "3. 直接输出结项总结正文。",
      "",
      "--- 本地结构化草稿 ---",
      deterministicReport.closureSummary,
    ].join("\n");

    if (this.generateWorkstreamClosureSummary) {
      try {
        const synthesized = await this.generateWorkstreamClosureSummary({
          workstream,
          coordinatorBot: coordBot,
          deterministicSummary: deterministicReport.closureSummary,
          prompt,
        });
        const trimmed = typeof synthesized === "string" ? synthesized.trim() : "";
        if (trimmed && !isSilentNoReply(trimmed)) {
          return {
            closureSummary: truncateToUtf8Bytes(
              sanitizeTextForClosure(trimmed),
              WORKSTREAM_CLOSURE_MAX_BYTES,
            ),
            usedBotCoordinator: true,
            fallbackReason: null,
          };
        }
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_empty_output",
          note: "Coordinator Bot returned empty closure synthesis output.",
        };
      } catch (err) {
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_synthesis_failed",
          note: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const node = this.orchestrator.getNode(coordBot.defaultNodeId);
    if (!node || !this.isNodeConnected(coordBot.defaultNodeId)) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Coordinator Bot "${coordBot.name}" node "${coordBot.defaultNodeId}" is offline.`,
      };
    }
    if (
      node.capabilities.acpProviders.length > 0 &&
      !node.capabilities.acpProviders.includes(coordBot.defaultProvider)
    ) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Provider "${coordBot.defaultProvider}" is unavailable on node "${node.id}".`,
      };
    }

    let cwd = coordBot.homeDir || this.defaultCwd || node.allowedRoots[0] || "";
    if (
      node.allowedRoots.length > 0 &&
      (!cwd || !isUnderRemoteRoot(node.platform, cwd, node.allowedRoots))
    ) {
      cwd = node.allowedRoots[0]!;
    }
    if (!cwd) {
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: "no_online_coordinator",
        note: `Coordinator Bot "${coordBot.name}" has no valid working directory on node "${node.id}".`,
      };
    }

    const runId = `ephem_closure_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const ephemeralSessionId = `ephem_ws_${workstream.id}_${runId.slice(-6)}`;
    const completion = new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.ephemeralRunResolvers.delete(runId);
        if (this.isNodeConnected(node.id)) {
          this.sendNodeNotification(
            node.id,
            "session.cancel",
            {
              sessionId: ephemeralSessionId,
              runId,
              newGeneration: 2,
              reason: "closure_synthesis_timeout",
            },
            "control",
          );
        }
        reject(new Error(`Coordinator synthesis timed out after ${this.closureSynthesisTimeoutMs}ms`));
      }, this.closureSynthesisTimeoutMs);
      timer.unref?.();
      this.ephemeralRunResolvers.set(runId, { resolve, reject, timer });
    });
    completion.catch(() => undefined);

    try {
      await this.callNodeRpc(
        node.id,
        "session.run_turn",
        {
          runId,
          sessionId: ephemeralSessionId,
          generation: 1,
          provider: coordBot.defaultProvider,
          model: coordBot.defaultModel,
          effort: "low",
          cwd,
          systemPrompt:
            "You are a read-only Nous Workstream closure synthesizer. Output concise Markdown with sections `## 最终方案`, `## 关键拍板`, `## 踩坑与可复用结论`. Do NOT run tools, edit files, or include any secrets.",
          userPrompt: prompt,
          artifacts: [],
          permissionLevel: "L0",
          acpPermissionPolicy: "strict_ask",
          useSandbox: this.defaultUseSandbox,
          allowedDomains: [],
          mcpServers: [],
        },
        { priority: "normal", timeoutMs: Math.min(10_000, this.closureSynthesisTimeoutMs) },
      );
      const rawText = await completion;
      const trimmed = rawText.trim();
      if (!trimmed || isSilentNoReply(trimmed)) {
        return {
          closureSummary: deterministicReport.closureSummary,
          usedBotCoordinator: false,
          fallbackReason: "coordinator_empty_output",
          note: "Coordinator Bot returned empty closure synthesis output.",
        };
      }
      return {
        closureSummary: truncateToUtf8Bytes(
          sanitizeTextForClosure(trimmed),
          WORKSTREAM_CLOSURE_MAX_BYTES,
        ),
        usedBotCoordinator: true,
        fallbackReason: null,
      };
    } catch (err) {
      const pending = this.ephemeralRunResolvers.get(runId);
      if (pending) {
        clearTimeout(pending.timer);
        this.ephemeralRunResolvers.delete(runId);
      }
      const message = err instanceof Error ? err.message : String(err);
      const isTimeout = /timed out/i.test(message);
      return {
        closureSummary: deterministicReport.closureSummary,
        usedBotCoordinator: false,
        fallbackReason: isTimeout ? "coordinator_synthesis_timeout" : "coordinator_synthesis_failed",
        note: message,
      };
    }
  }

  private broadcastWorkstreamUpdate(
    workstreamId: string,
    action: string,
    extra?: Record<string, unknown>,
  ): void {
    this.broadcastUi({
      scope: "durable",
      event: {
        kind: "workstream_updated",
        workstreamId,
        payload: {
          workstreamId,
          action,
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  private broadcastNodeStatus(
    nodeId: string,
    status: "online" | "offline",
    extra?: {
      lastHeartbeat?: number;
      cpuLoadPct?: number | null;
      memoryUsedMb?: number | null;
      agentVersion?: string | null;
      action?: string;
      offlineDismissedAt?: number | null;
    },
  ): void {
    this.broadcastUi({
      scope: "durable",
      event: {
        kind: "node_status",
        payload: {
          nodeId,
          status,
          ...(extra?.lastHeartbeat !== undefined ? { lastHeartbeat: extra.lastHeartbeat } : {}),
          ...(extra?.cpuLoadPct !== undefined ? { cpuLoadPct: extra.cpuLoadPct } : {}),
          ...(extra?.memoryUsedMb !== undefined ? { memoryUsedMb: extra.memoryUsedMb } : {}),
          ...(extra?.agentVersion !== undefined ? { agentVersion: extra.agentVersion } : {}),
          ...(extra?.action !== undefined ? { action: extra.action } : {}),
          ...(extra?.offlineDismissedAt !== undefined
            ? { offlineDismissedAt: extra.offlineDismissedAt }
            : {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  private cleanupDeletedSessionMemory(sessionId: string): void {
    this.sessionLastCwd.delete(sessionId);
    this.sessionBriefHashes.delete(sessionId);
    this.toolCallCategoriesBySession.delete(sessionId);
    this.tools.clearSessionState(sessionId);
    this.reclaimSessionBrowserLeases(sessionId);
    this.cleanupSessionTakeoverRuntimeState(sessionId, { unpauseOnNode: false });
    this.decisionResumeInFlight.delete(sessionId);
  }

  public hasActiveBrowserStream(nodeId: string, profileId: string): boolean {
    const viewers = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
    return Boolean(viewers && viewers.size > 0);
  }

  public getActiveInteractiveProfileLock(
    nodeId: string,
    profileId: string,
    now = Date.now(),
  ): InteractiveProfileLock | undefined {
    const key = `${nodeId}::${profileId}`;
    const lock = this.interactiveProfileLocks.get(key);
    if (!lock) return undefined;
    if (now - lock.lastActiveAt > this.interactiveProfileLockTtlMs) {
      this.interactiveProfileLocks.delete(key);
      return undefined;
    }
    return lock;
  }

  private acquireInteractiveProfileLock(
    params: Omit<InteractiveProfileLock, "lastActiveAt"> & { now?: number },
  ): InteractiveProfileLock {
    const key = `${params.nodeId}::${params.profileId}`;
    const resolvedSessionId =
      params.sessionId ??
      (params.takeoverId ? this.orchestrator.getBrowserTakeover(params.takeoverId)?.sessionId : undefined) ??
      (params.leaseId ? this.browserLeases.get(params.leaseId)?.sessionId : undefined);
    const lock: InteractiveProfileLock = {
      viewerId: params.viewerId,
      nodeId: params.nodeId,
      profileId: params.profileId,
      ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
      ...(params.takeoverId ? { takeoverId: params.takeoverId } : {}),
      ...(params.leaseId ? { leaseId: params.leaseId } : {}),
      ...(params.tabLabel ? { tabLabel: params.tabLabel } : {}),
      lastActiveAt: params.now ?? Date.now(),
    };
    this.interactiveProfileLocks.set(key, lock);
    return lock;
  }

  private releaseInteractiveProfileLockByViewer(
    viewerId: string,
    nodeId: string,
    profileId: string,
  ): void {
    const key = `${nodeId}::${profileId}`;
    const lock = this.interactiveProfileLocks.get(key);
    if (!lock || lock.viewerId !== viewerId) return;

    // Transfer lock smoothly if another connected viewer on this profile is still in interactive mode
    const viewerIds = this.browserViewersByProfile.get(key);
    if (viewerIds) {
      for (const otherId of viewerIds) {
        if (otherId === viewerId) continue;
        const other = this.browserViewers.get(otherId);
        if (other && other.mode === "interactive" && other.ws.readyState === other.ws.OPEN) {
          this.acquireInteractiveProfileLock({
            viewerId: other.viewerId,
            nodeId: other.nodeId,
            profileId: other.profileId,
            ...(other.leaseId ? { leaseId: other.leaseId } : {}),
            ...(other.takeoverId ? { takeoverId: other.takeoverId } : {}),
          });
          return;
        }
      }
    }
    this.interactiveProfileLocks.delete(key);
  }

  private releaseInteractiveProfileLockForTakeover(
    takeover: Pick<BrowserTakeoverRecord, "id" | "nodeId" | "profileId" | "leaseId">,
  ): void {
    const key = `${takeover.nodeId}::${takeover.profileId}`;
    const lock = this.interactiveProfileLocks.get(key);
    if (
      lock &&
      (!lock.takeoverId ||
        lock.takeoverId === takeover.id ||
        (takeover.leaseId && lock.leaseId === takeover.leaseId))
    ) {
      this.interactiveProfileLocks.delete(key);
    }

    // Downgrade any connected viewer bound to this resolved takeover back to spectate mode
    const viewerIds = this.browserViewersByProfile.get(key);
    if (viewerIds) {
      for (const viewerId of viewerIds) {
        const viewer = this.browserViewers.get(viewerId);
        if (!viewer || viewer.takeoverId !== takeover.id) continue;
        viewer.takeoverId = undefined;
        if (viewer.mode === "interactive") {
          viewer.mode = "spectate";
          if (viewer.ws.readyState === viewer.ws.OPEN) {
            viewer.ws.send(
              JSON.stringify({
                type: "status",
                profileId: viewer.profileId,
                viewerId: viewer.viewerId,
                connected: true,
                screencasting: true,
                mode: "spectate",
                interactiveLockedByOther: this.isInteractiveLockedByOther(
                  viewer.nodeId,
                  viewer.profileId,
                  viewer.viewerId,
                ),
                pausedBotCount: this.countFrozenSiblingBots(viewer.nodeId, viewer.profileId),
              }),
            );
          }
        }
      }
    }
  }

  public sweepStaleInteractiveProfileLocks(now = Date.now()): number {
    let released = 0;
    for (const [key, lock] of [...this.interactiveProfileLocks.entries()]) {
      if (now - lock.lastActiveAt > this.interactiveProfileLockTtlMs) {
        this.interactiveProfileLocks.delete(key);
        released += 1;
      }
    }
    return released;
  }

  private isInteractiveLockedByOther(nodeId: string, profileId: string, viewerId: string): boolean {
    const lock = this.getActiveInteractiveProfileLock(nodeId, profileId);
    return Boolean(lock && lock.viewerId !== viewerId);
  }

  private countFrozenSiblingBots(nodeId: string, profileId: string): number {
    const sessions = new Set<string>();
    for (const lease of this.browserLeases.listByNode(nodeId)) {
      if (lease.profileId !== profileId) continue;
      if (lease.source !== "mcp") continue;
      if (this.pausedLeases.has(lease.leaseId)) continue;
      sessions.add(lease.sessionId);
    }
    return sessions.size;
  }

  private hydratePausedLeasesFromOpenTakeovers(): void {
    for (const takeover of this.orchestrator.listPendingBrowserTakeovers()) {
      if (!takeover.leaseId) continue;
      this.pausedLeases.set(takeover.leaseId, {
        takeoverId: takeover.id,
        sessionId: takeover.sessionId,
        nodeId: takeover.nodeId,
        profileId: takeover.profileId,
        pausedAt: takeover.createdAt,
      });
    }
  }

  private unpauseLease(
    leaseId: string | null | undefined,
    takeoverId?: string,
    opts: { notifyNode?: boolean } = {},
  ): boolean {
    if (!leaseId) return false;
    const existing = this.pausedLeases.get(leaseId);
    if (existing && takeoverId && existing.takeoverId !== takeoverId) {
      return false;
    }
    const deleted = this.pausedLeases.delete(leaseId);
    const targetNodeId = existing?.nodeId ?? this.browserLeases.get(leaseId)?.nodeId;
    if (opts.notifyNode !== false && targetNodeId && this.isNodeConnected(targetNodeId)) {
      void this.callNodeRpc(
        targetNodeId,
        "browser.resume_lease",
        {
          leaseId,
          ...(takeoverId ? { takeoverId } : {}),
        },
        { priority: "control", timeoutMs: 10_000 },
      ).catch(() => undefined);
    }
    return deleted;
  }

  private cleanupSessionTakeoverRuntimeState(
    sessionId: string,
    opts: { unpauseOnNode?: boolean } = {},
  ): boolean {
    const remainingOpenIds = new Set(
      this.orchestrator.listPendingBrowserTakeovers({ sessionId }).map((t) => t.id),
    );
    let changed = false;

    for (const [leaseId, entry] of [...this.pausedLeases.entries()]) {
      if (entry.sessionId !== sessionId) continue;
      if (remainingOpenIds.has(entry.takeoverId)) continue;
      this.pausedLeases.delete(leaseId);
      changed = true;
      if (opts.unpauseOnNode !== false && this.isNodeConnected(entry.nodeId)) {
        void this.callNodeRpc(
          entry.nodeId,
          "browser.resume_lease",
          { leaseId, takeoverId: entry.takeoverId },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
      }
    }

    for (const [key, lock] of [...this.interactiveProfileLocks.entries()]) {
      if (lock.sessionId !== sessionId) continue;
      if (lock.takeoverId && remainingOpenIds.has(lock.takeoverId)) continue;
      this.interactiveProfileLocks.delete(key);
      changed = true;
    }

    return changed;
  }

  private signTakeoverScreenshotUrl(artifactId?: string | null): string | undefined {
    const id = typeof artifactId === "string" ? artifactId.trim() : "";
    if (!id) return undefined;
    const token = this.artifacts.signToken(id);
    return `/api/v1/artifacts/${encodeURIComponent(id)}?token=${encodeURIComponent(token)}`;
  }

  private enrichTakeoverEventPayload(rawPayload: unknown): unknown {
    if (!rawPayload || typeof rawPayload !== "object" || Array.isArray(rawPayload)) {
      return rawPayload;
    }
    const payload = rawPayload as Record<string, unknown>;
    const artifactId =
      typeof payload.screenshotArtifactId === "string" ? payload.screenshotArtifactId.trim() : "";
    const screenshotUrl = this.signTakeoverScreenshotUrl(artifactId);
    if (!screenshotUrl) {
      return rawPayload;
    }
    return {
      ...payload,
      screenshotUrl,
    };
  }

  private enrichBrowserTakeover(rec: BrowserTakeoverRecord): EnrichedBrowserTakeover {
    const bot = rec.botId ? this.orchestrator.getBot(rec.botId) : null;
    const sess = this.orchestrator.getSession(rec.sessionId);
    const node = this.orchestrator.getNode(rec.nodeId);
    const screenshotUrl = this.signTakeoverScreenshotUrl(rec.screenshotArtifactId);
    return {
      ...rec,
      ...(bot?.name ? { botName: bot.name } : {}),
      ...(sess?.title ? { sessionTitle: sess.title } : {}),
      ...(node?.name ? { nodeName: node.name } : {}),
      ...(screenshotUrl ? { screenshotUrl } : {}),
    };
  }

  private broadcastBrowserTakeoversUpdated(
    action: string,
    takeover?: BrowserTakeoverRecord,
    extra?: Record<string, unknown>,
  ): void {
    const enriched = takeover ? this.enrichBrowserTakeover(takeover) : undefined;
    this.broadcastUi({
      scope: "durable",
      event: {
        kind: "browser_takeovers_updated",
        ...(enriched ? { sessionId: enriched.sessionId } : {}),
        payload: {
          action,
          ...(enriched
            ? {
                takeover: enriched,
                takeoverId: enriched.id,
                sessionId: enriched.sessionId,
                nodeId: enriched.nodeId,
                profileId: enriched.profileId,
                status: enriched.status,
              }
            : {}),
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  private applyNodeCapabilitiesUpdate(
    nodeId: string,
    capabilities: NodeCapabilities,
    timestamp?: number,
  ): NodeRecord | null {
    const existing = this.orchestrator.getNode(nodeId);
    if (!existing) return null;
    const updated = this.orchestrator.upsertNode({
      id: existing.id,
      name: existing.name,
      platform: existing.platform,
      arch: existing.arch,
      publicKey: existing.publicKey,
      capabilities,
      allowedRoots: existing.allowedRoots,
      status: this.isNodeConnected(nodeId) ? "online" : existing.status,
      cpuLoadPct: existing.cpuLoadPct,
      memoryUsedMb: existing.memoryUsedMb,
      agentVersion: existing.agentVersion,
    });
    const ts = timestamp ?? Date.now();
    this.broadcastUi({
      scope: "durable",
      event: {
        kind: "nodes_updated",
        payload: {
          nodeId,
          capabilities: updated.capabilities,
          timestamp: ts,
        },
        createdAt: Date.now(),
      },
    });
    return updated;
  }

  private persistSsoProbeMeta(
    nodeId: string,
    profileId: string,
    rawResult: unknown,
    opts?: { checkUrl?: string; loginUrlPattern?: string },
  ): BrowserSsoHealth | null {
    const candidate =
      rawResult && typeof rawResult === "object" && !Array.isArray(rawResult) && "health" in rawResult
        ? (rawResult as { health?: unknown }).health
        : rawResult;
    const parsed = BrowserSsoHealthSchema.safeParse(candidate);
    if (!parsed.success) return null;
    const health = parsed.data;
    try {
      this.orchestrator.upsertBrowserProfileMeta(nodeId, profileId, {
        ...(opts?.checkUrl ? { checkUrl: opts.checkUrl } : {}),
        ...(opts?.loginUrlPattern ? { loginUrlPattern: opts.loginUrlPattern } : {}),
        lastSsoStatus: health.status,
        lastSsoUrl: health.currentUrl
          ? (sanitizeTakeoverUrl(health.currentUrl) ?? redactSecrets(health.currentUrl))
          : null,
        lastSsoDetail: health.detail ? redactSecrets(health.detail).slice(0, 2000) : null,
        lastCheckedAt: health.checkedAt,
      });
    } catch {
      // Best-effort metadata persistence; never fail probe RPC response
    }
    return health;
  }

  private pushBrowserTakeoverCardToBoundChannels(takeover: BrowserTakeoverRecord): void {
    const sess = this.orchestrator.getSession(takeover.sessionId);
    const generation = sess?.generation ?? takeover.requestedGeneration;
    const botName = takeover.botId ? this.orchestrator.getBot(takeover.botId)?.name : undefined;
    const takeoverUrl = buildTakeoverDeepLinkUrl(this.baseUrl, takeover);
    const bindings = this.orchestrator.listChannelBindingsBySession(takeover.sessionId);

    for (const b of bindings) {
      if (!this.channels.getAdapter(b.channelId)) continue;
      const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
      const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
      const channelMeta = this.extractBindingChannelMeta(b.meta);
      const card = ChannelGateway.buildBrowserTakeoverCard(
        convKey,
        {
          id: takeover.id,
          reason: takeover.reason,
          nodeId: takeover.nodeId,
          profileId: takeover.profileId,
          ...(botName ? { botName } : {}),
          ...(takeover.hintUrl ? { hintUrl: takeover.hintUrl } : {}),
        },
        {
          ...(takeoverUrl ? { takeoverUrl } : {}),
          ...(threadKey ? { threadKey } : {}),
          ...(takeover.screenshotArtifactId ? { artifactIds: [takeover.screenshotArtifactId] } : {}),
          ...(channelMeta ? { channelMeta } : {}),
        },
      );
      this.orchestrator.enqueueChannelOutbound(takeover.sessionId, b.channelId, generation, card);
    }
  }

  private enrichDecisionRequest(decision: DecisionRequestRecord): DecisionRequestRecord {
    const bot = decision.botId ? this.orchestrator.getBot(decision.botId) : null;
    const sess = this.orchestrator.getSession(decision.sessionId);
    return {
      ...decision,
      botName: bot?.name ?? decision.botName ?? null,
      sessionTitle: sess?.title ?? decision.sessionTitle ?? null,
    };
  }

  private broadcastDecisionsUpdated(
    action: string,
    decision?: DecisionRequestRecord,
    extra?: Record<string, unknown>,
  ): void {
    const enriched = decision ? this.enrichDecisionRequest(decision) : undefined;
    this.broadcastUi({
      scope: "durable",
      event: {
        kind: "decisions_updated",
        ...(enriched ? { sessionId: enriched.sessionId } : {}),
        payload: {
          action,
          ...(enriched
            ? {
                decision: enriched,
                decisionId: enriched.id,
                sessionId: enriched.sessionId,
                status: enriched.status,
              }
            : {}),
          ...(extra ?? {}),
        },
        createdAt: Date.now(),
      },
    });
  }

  private buildDecisionResumePrompt(decision: DecisionRequestRecord): string {
    const optionMap = new Map(decision.options.map((o) => [o.id, o]));
    const selectedIds = decision.selectedOptionIds ?? [];
    const lines: string[] = [
      `[DECISION_ANSWERED decisionId=${decision.id}]`,
      `Title: ${decision.title}`,
      `Question: ${decision.question}`,
    ];
    if (selectedIds.length > 0) {
      lines.push("Selected option(s):");
      for (const id of selectedIds) {
        const opt = optionMap.get(id);
        lines.push(opt ? `- ${opt.label} (${opt.id})` : `- ${id}`);
      }
    }
    if (decision.customText?.trim()) {
      lines.push(`Custom answer: ${decision.customText.trim()}`);
    }
    if (decision.answeredBy) {
      lines.push(`Answered by: ${decision.answeredBy}`);
    }
    lines.push("", "Continue execution using the owner's decision above.");
    return lines.join("\n");
  }

  public async dispatchPendingDecisionResumes(sessionId: string): Promise<boolean> {
    if (this.decisionResumeInFlight.has(sessionId)) return false;
    const sess = this.orchestrator.getSession(sessionId);
    if (!sess || (sess.status !== "idle" && sess.status !== "paused") || sess.rolledOverTo !== null) {
      return false;
    }

    const pending = this.orchestrator.peekUndispatchedDecisionResumes(sessionId);
    if (pending.length === 0) return false;

    const dec = pending[0]!;
    this.decisionResumeInFlight.add(sessionId);
    try {
      const bot = this.orchestrator.getBot(sess.botId);
      const cwd =
        this.sessionLastCwd.get(sess.id) ??
        (sess.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        this.defaultCwd ??
        process.cwd();
      const userPrompt = this.buildDecisionResumePrompt(dec);

      await this.submitTurnWithBriefRefreshAsync({
        callerId: "hub:decision_resume",
        requestId: `decision_resume_${dec.id}`,
        sessionId: sess.id,
        cwd,
        userPrompt,
        useSandbox: this.defaultUseSandbox,
      });

      this.orchestrator.markDecisionResumeDispatched(dec.id);
      return true;
    } catch {
      return false;
    } finally {
      this.decisionResumeInFlight.delete(sessionId);
    }
  }

  private handleSessionBecameIdleForTakeovers(sessionId: string): boolean {
    const undispatchedTakeovers = this.orchestrator.peekUndispatchedTakeoverResumes(sessionId);
    if (undispatchedTakeovers.length > 0) {
      void this.dispatchPendingTakeoverResumes(sessionId);
      return true;
    }
    const undispatchedDecisions = this.orchestrator.peekUndispatchedDecisionResumes(sessionId);
    if (undispatchedDecisions.length > 0) {
      void this.dispatchPendingDecisionResumes(sessionId);
      return true;
    }
    const pausedTakeover = this.orchestrator.transitionSessionToPausedIfTakeoverOpen(sessionId);
    if (pausedTakeover) {
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_status",
          sessionId,
          payload: {
            sessionId,
            status: "paused",
            reason: "browser_takeover",
          },
          createdAt: Date.now(),
        },
      });
      this.broadcastBrowserTakeoversUpdated("session_paused", undefined, {
        sessionId,
        status: "paused",
      });
      return true;
    }
    const pausedDecision = this.orchestrator.transitionSessionToPausedIfDecisionPending(sessionId);
    if (pausedDecision) {
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_status",
          sessionId,
          payload: {
            sessionId,
            status: "paused",
            reason: "decision_pending",
          },
          createdAt: Date.now(),
        },
      });
      this.broadcastDecisionsUpdated("session_paused", undefined, {
        sessionId,
        status: "paused",
      });
      return true;
    }
    return false;
  }

  public async dispatchPendingTakeoverResumes(sessionId: string): Promise<boolean> {
    if (this.takeoverResumeInFlight.has(sessionId)) return false;
    const sess = this.orchestrator.getSession(sessionId);
    if (!sess || (sess.status !== "idle" && sess.status !== "paused") || sess.rolledOverTo !== null) {
      return false;
    }

    const pending = this.orchestrator.peekUndispatchedTakeoverResumes(sessionId);
    if (pending.length === 0) return false;

    const rec = pending[0]!;
    this.takeoverResumeInFlight.add(sessionId);
    try {
      let effectiveLeaseId = rec.leaseId ?? undefined;
      let reacquiredLease = false;

      if (rec.status === "completed") {
        const liveLease = effectiveLeaseId ? this.browserLeases.get(effectiveLeaseId) : undefined;
        const leaseStillLive = Boolean(
          liveLease && liveLease.nodeId === rec.nodeId && liveLease.sessionId === sess.id,
        );
        if (leaseStillLive && effectiveLeaseId) {
          this.browserLeases.touch(
            effectiveLeaseId,
            rec.resolvedUrl ? { url: rec.resolvedUrl } : undefined,
          );
        } else if (this.isNodeConnected(rec.nodeId)) {
          // NodeAgent restarted or original lease was lost: best-effort re-acquire lease reusing persistent Chrome cookies
          try {
            const targetUrl =
              sanitizeTakeoverUrl(rec.resolvedUrl) ??
              sanitizeTakeoverUrl(rec.hintUrl) ??
              sanitizeTakeoverUrl(rec.checkUrl);
            const acquireReq = BrowserLeaseRequestSchema.parse({
              profileId: rec.profileId,
              sessionId: sess.id,
              ...(targetUrl ? { initialUrl: targetUrl } : {}),
              allowedDomains: [],
            });
            const acquiredRaw = await this.callNodeRpc<unknown>(
              rec.nodeId,
              "browser.acquire",
              acquireReq,
              { timeoutMs: 45_000 },
            );
            const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
            if (acquired) {
              this.browserLeases.register({
                leaseId: acquired.leaseId,
                nodeId: rec.nodeId,
                profileId: acquired.profileId ?? rec.profileId,
                sessionId: sess.id,
                allowedDomains: [],
                ephemeral: false,
                lastUsedAt: acquired.lastUsedAt ?? acquired.createdAt ?? Date.now(),
                source: "mcp",
                tabIndex: acquired.tabIndex,
                targetId: acquired.targetId,
                url: acquired.url ?? targetUrl,
              });
              effectiveLeaseId = acquired.leaseId;
              reacquiredLease = true;
            } else {
              effectiveLeaseId = undefined;
            }
          } catch {
            // Non-fatal: continuation turn still informs Bot to open a tab if needed
            effectiveLeaseId = undefined;
          }
        }
      }

      const bot = this.orchestrator.getBot(sess.botId);
      const cwd =
        this.sessionLastCwd.get(sess.id) ??
        (sess.worktreePath?.trim() || undefined) ??
        (bot?.homeDir?.trim() || undefined) ??
        this.defaultCwd ??
        process.cwd();
      const userPrompt = buildTakeoverResumePrompt({
        takeover: rec,
        effectiveLeaseId,
        reacquiredLease,
      });

      await this.submitTurnWithBriefRefreshAsync({
        callerId: "hub:browser_takeover",
        requestId: `takeover_resume_${rec.id}`,
        sessionId: sess.id,
        cwd,
        userPrompt,
        useSandbox: this.defaultUseSandbox,
      });

      // Mark dispatched ONLY AFTER continuation turn submission succeeds
      this.orchestrator.markTakeoverResumeDispatched(rec.id);
      return true;
    } catch {
      // Leave resume_dispatched_at NULL so a subsequent idle transition or retry can still resume
      return false;
    } finally {
      this.takeoverResumeInFlight.delete(sessionId);
    }
  }

  private async completeOrCancelBrowserTakeover(params: {
    takeoverId: string;
    decision: "complete" | "cancel";
    resolvedBy: string;
    note?: string;
    runSsoProbe?: boolean;
    checkUrl?: string;
    loginUrlPattern?: string;
  }): Promise<{
    ok: true;
    takeover: EnrichedBrowserTakeover;
    resumed: boolean;
    supersededReason?: string;
    sso?: BrowserSsoHealth;
  }> {
    const existing = this.orchestrator.getBrowserTakeover(params.takeoverId);
    if (!existing) {
      throw new GuardrailError("TAKEOVER_NOT_FOUND", `Unknown browser takeover: ${params.takeoverId}`);
    }
    if (existing.status !== "waiting_human" && existing.status !== "in_progress") {
      throw new GuardrailError(
        "TAKEOVER_ALREADY_RESOLVED",
        `Browser takeover ${params.takeoverId} is already resolved (${existing.status})`,
      );
    }

    let resolvedUrl: string | undefined;
    let ssoStatus: BrowserSsoStatus | undefined;
    let ssoResult: BrowserSsoHealth | undefined;

    if (params.decision === "complete" && this.isNodeConnected(existing.nodeId)) {
      const profileMeta = this.orchestrator.getBrowserProfileMeta(existing.nodeId, existing.profileId);
      const effectiveCheckUrl =
        params.checkUrl ?? existing.checkUrl ?? profileMeta?.checkUrl ?? undefined;
      const effectiveLoginPattern =
        params.loginUrlPattern ?? existing.loginUrlPattern ?? profileMeta?.loginUrlPattern ?? undefined;
      const liveLeaseId =
        existing.leaseId && this.browserLeases.get(existing.leaseId)?.nodeId === existing.nodeId
          ? existing.leaseId
          : undefined;
      const shouldProbe =
        params.runSsoProbe !== false &&
        Boolean(effectiveCheckUrl) &&
        (params.runSsoProbe === true || Boolean(params.checkUrl || existing.checkUrl));

      if (shouldProbe && effectiveCheckUrl) {
        try {
          const probeParams = BrowserSsoProbeParamsSchema.parse({
            profileId: existing.profileId,
            checkUrl: effectiveCheckUrl,
            ...(effectiveLoginPattern ? { loginUrlPattern: effectiveLoginPattern } : {}),
            ...(liveLeaseId ? { leaseId: liveLeaseId } : {}),
          });
          const rawProbe = await this.callNodeRpc<unknown>(
            existing.nodeId,
            "browser.sso_probe",
            probeParams,
            { timeoutMs: 25_000 },
          );
          const health = this.persistSsoProbeMeta(existing.nodeId, existing.profileId, rawProbe, {
            checkUrl: effectiveCheckUrl,
            loginUrlPattern: effectiveLoginPattern,
          });
          if (health) {
            ssoResult = health;
            ssoStatus = health.status;
            if (health.currentUrl) {
              resolvedUrl = sanitizeTakeoverUrl(health.currentUrl) ?? redactSecrets(health.currentUrl);
            }
          }
        } catch {
          // Best-effort pre-complete live check; fall back to get_url if available
        }
      }

      if (!resolvedUrl && liveLeaseId) {
        try {
          const urlRes = await this.callNodeRpc<{ output?: unknown; url?: unknown }>(
            existing.nodeId,
            "browser.action",
            BrowserActionParamsSchema.parse({
              leaseId: liveLeaseId,
              action: "get_url",
              observe: false,
            }),
            { timeoutMs: 10_000 },
          );
          const rawUrl =
            typeof urlRes?.url === "string"
              ? urlRes.url.trim()
              : typeof urlRes?.output === "string"
                ? urlRes.output.trim()
                : "";
          if (rawUrl) {
            resolvedUrl = sanitizeTakeoverUrl(rawUrl) ?? undefined;
          }
        } catch {
          // Non-fatal
        }
      }
    }

    const resolved = this.orchestrator.resolveBrowserTakeover(params.takeoverId, {
      status: params.decision === "complete" ? "completed" : "cancelled",
      resolvedBy: params.resolvedBy,
      ...(params.note !== undefined && params.note.trim().length > 0
        ? { resolutionNote: redactSecrets(params.note.trim()) }
        : {}),
      ...(resolvedUrl ? { resolvedUrl } : {}),
      ...(ssoStatus ? { ssoStatus } : {}),
    });

    this.releaseInteractiveProfileLockForTakeover(resolved.takeover);
    this.unpauseLease(resolved.takeover.leaseId, resolved.takeover.id, { notifyNode: true });
    this.broadcastBrowserTakeoversUpdated(resolved.takeover.status, resolved.takeover, {
      ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
    });

    let resumed = false;
    if (resolved.shouldResume) {
      resumed = await this.dispatchPendingTakeoverResumes(resolved.takeover.sessionId);
    }

    return {
      ok: true,
      takeover: this.enrichBrowserTakeover(resolved.takeover),
      resumed,
      ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
      ...(ssoResult ? { sso: ssoResult } : {}),
    };
  }

  public async sweepBrowserTakeoversAndLocks(
    now = Date.now(),
  ): Promise<{ expiredTakeoverIds: string[]; releasedLocks: number }> {
    const releasedLocks = this.sweepStaleInteractiveProfileLocks(now);
    const expired = this.orchestrator.expireStaleBrowserTakeovers(now);
    for (const rec of expired) {
      this.unpauseLease(rec.leaseId, rec.id, { notifyNode: true });
      this.releaseInteractiveProfileLockForTakeover(rec);
    }
    if (expired.length > 0) {
      this.broadcastBrowserTakeoversUpdated("expired", undefined, {
        expiredIds: expired.map((r) => r.id),
      });
    }
    return {
      expiredTakeoverIds: expired.map((r) => r.id),
      releasedLocks,
    };
  }

  private deliverToBrowserViewers(
    nodeId: string,
    profileId: string,
    viewerId: string | undefined,
    payload: unknown,
  ): void {
    const rawStr = JSON.stringify(payload);
    if (viewerId) {
      const viewer = this.browserViewers.get(viewerId);
      if (
        viewer &&
        viewer.nodeId === nodeId &&
        viewer.profileId === profileId &&
        viewer.ws.readyState === viewer.ws.OPEN
      ) {
        viewer.ws.send(rawStr);
      }
      return;
    }
    const viewerIds = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
    if (!viewerIds || viewerIds.size === 0) return;
    for (const id of viewerIds) {
      const viewer = this.browserViewers.get(id);
      if (viewer && viewer.ws.readyState === viewer.ws.OPEN) {
        viewer.ws.send(rawStr);
      }
    }
  }

  private closeBrowserViewersForNode(nodeId: string, reason: string): void {
    for (const [key, lock] of [...this.interactiveProfileLocks.entries()]) {
      if (lock.nodeId === nodeId) {
        this.interactiveProfileLocks.delete(key);
      }
    }
    for (const viewer of [...this.browserViewers.values()]) {
      if (viewer.nodeId !== nodeId) continue;
      if (viewer.ws.readyState === viewer.ws.OPEN) {
        try {
          viewer.ws.send(
            JSON.stringify({
              type: "stream_closed",
              profileId: viewer.profileId,
              viewerId: viewer.viewerId,
              reason,
            }),
          );
        } catch {
          // ignore
        }
        try {
          viewer.ws.close(1012, reason);
        } catch {
          // ignore
        }
      }
    }
  }

  private reclaimSessionBrowserLeases(sessionId: string): void {
    const removed = this.browserLeases.deleteBySession(sessionId);
    for (const lease of removed) {
      this.pausedLeases.delete(lease.leaseId);
      if (this.isNodeConnected(lease.nodeId)) {
        void this.callNodeRpc(
          lease.nodeId,
          "browser.release",
          { leaseId: lease.leaseId },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
      }
    }
  }

  public async reapIdleBrowserLeases(
    now = Date.now(),
    maxIdleMs = this.browserLeaseIdleTtlMs,
  ): Promise<string[]> {
    const openTakeovers = this.orchestrator.listPendingBrowserTakeovers();
    const openTakeoverLeaseIds = new Set<string>();
    const openTakeoverSessionProfiles = new Set<string>();
    for (const t of openTakeovers) {
      if (t.leaseId) openTakeoverLeaseIds.add(t.leaseId);
      openTakeoverSessionProfiles.add(`${t.sessionId}::${t.nodeId}::${t.profileId}`);
    }

    const expired = this.browserLeases.findIdleLeases(
      maxIdleMs,
      now,
      (nodeId, profileId) => this.hasActiveBrowserStream(nodeId, profileId),
      (lease) =>
        this.pausedLeases.has(lease.leaseId) ||
        openTakeoverLeaseIds.has(lease.leaseId) ||
        openTakeoverSessionProfiles.has(`${lease.sessionId}::${lease.nodeId}::${lease.profileId}`) ||
        Boolean(this.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId, now)),
    );
    const reapedIds: string[] = [];
    for (const lease of expired) {
      this.browserLeases.delete(lease.leaseId);
      this.pausedLeases.delete(lease.leaseId);
      reapedIds.push(lease.leaseId);
      if (this.isNodeConnected(lease.nodeId)) {
        await this.callNodeRpc(
          lease.nodeId,
          "browser.release",
          { leaseId: lease.leaseId },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
      }
    }
    return reapedIds;
  }

  private reconcileNodeBrowserLeases(
    nodeId: string,
    activeBrowserLeases: BrowserTabLease[],
  ): void {
    const reportedIds = new Set(activeBrowserLeases.map((l) => l.leaseId));
    const openTakeoversByLease = new Map<string, BrowserTakeoverRecord>();
    for (const t of this.orchestrator.listPendingBrowserTakeovers({ nodeId })) {
      if (t.leaseId) openTakeoversByLease.set(t.leaseId, t);
    }

    // 1. Drop Hub-side leases for this node that are no longer reported by the node
    for (const hubLease of this.browserLeases.listByNode(nodeId)) {
      if (!reportedIds.has(hubLease.leaseId)) {
        this.browserLeases.delete(hubLease.leaseId);
        this.pausedLeases.delete(hubLease.leaseId);
      }
    }

    // 2. Reconcile each lease reported by the reconnecting node
    const now = Date.now();
    for (const reported of activeBrowserLeases) {
      const existing = this.browserLeases.get(reported.leaseId);
      const isApiOrTakeover =
        existing?.source === "api" ||
        reported.sessionId === "web-takeover" ||
        reported.owner === "human";

      if (isApiOrTakeover) {
        this.browserLeases.register({
          leaseId: reported.leaseId,
          nodeId,
          profileId: reported.profileId,
          sessionId: reported.sessionId,
          allowedDomains: existing?.allowedDomains ?? [],
          ephemeral: existing?.ephemeral ?? false,
          lastUsedAt: Math.max(
            existing?.lastUsedAt ?? 0,
            reported.lastUsedAt ?? reported.createdAt ?? now,
          ),
          source: "api",
          tabIndex: reported.tabIndex,
          targetId: reported.targetId,
          url: reported.url ?? existing?.url,
        });
        continue;
      }

      const sess = this.orchestrator.getSession(reported.sessionId);
      if (!sess || sess.status === "closed" || sess.archived) {
        this.browserLeases.delete(reported.leaseId);
        this.pausedLeases.delete(reported.leaseId);
        void this.callNodeRpc(
          nodeId,
          "browser.release",
          { leaseId: reported.leaseId },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
        continue;
      }

      // Live active session: adopt/refresh lease in Hub registry
      this.browserLeases.register({
        leaseId: reported.leaseId,
        nodeId,
        profileId: reported.profileId,
        sessionId: reported.sessionId,
        allowedDomains: existing?.allowedDomains ?? [],
        ephemeral: existing?.ephemeral ?? false,
        lastUsedAt: Math.max(
          existing?.lastUsedAt ?? 0,
          reported.lastUsedAt ?? reported.createdAt ?? now,
        ),
        source: existing?.source ?? "mcp",
        tabIndex: reported.tabIndex,
        targetId: reported.targetId,
        url: reported.url ?? existing?.url,
      });

      const openTakeover = openTakeoversByLease.get(reported.leaseId);
      if (openTakeover) {
        this.pausedLeases.set(reported.leaseId, {
          takeoverId: openTakeover.id,
          sessionId: openTakeover.sessionId,
          nodeId,
          profileId: reported.profileId,
          pausedAt: openTakeover.createdAt,
        });
        if (!reported.paused) {
          void this.callNodeRpc(
            nodeId,
            "browser.pause_lease",
            { leaseId: reported.leaseId, takeoverId: openTakeover.id },
            { priority: "control", timeoutMs: 10_000 },
          ).catch(() => undefined);
        }
      } else if (reported.paused) {
        this.pausedLeases.delete(reported.leaseId);
        void this.callNodeRpc(
          nodeId,
          "browser.resume_lease",
          { leaseId: reported.leaseId },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
      }
    }
  }

  private materializeBrowserActionResult(
    result: unknown,
    opts: { sessionId?: string; baseUrl?: string } = {},
  ): Record<string, unknown> {
    if (!result || typeof result !== "object" || Array.isArray(result)) {
      return { output: typeof result === "string" ? redactSecrets(result) : String(result ?? "") };
    }
    const raw = result as Record<string, unknown>;
    const safeBase: Record<string, unknown> = { ...raw };
    if (typeof safeBase.output === "string") {
      safeBase.output = redactSecrets(safeBase.output);
    }
    const shotRaw = raw.screenshot;
    if (
      shotRaw &&
      typeof shotRaw === "object" &&
      !Array.isArray(shotRaw) &&
      typeof (shotRaw as { base64?: unknown }).base64 === "string" &&
      (shotRaw as { base64: string }).base64.length > 0
    ) {
      const shot = shotRaw as {
        mimeType?: unknown;
        base64: string;
        byteSize?: unknown;
        annotations?: unknown;
      };
      const mimeType =
        typeof shot.mimeType === "string" && shot.mimeType.trim().length > 0
          ? shot.mimeType.trim()
          : "image/jpeg";
      const data = Buffer.from(shot.base64, "base64");
      const stored = this.artifacts.put({
        data,
        mimeType,
        ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
        ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
      });
      const token = this.artifacts.signToken(stored.id, BROWSER_SCREENSHOT_ARTIFACT_TTL_MS);
      const effectiveBaseUrl = opts.baseUrl ?? this.baseUrl;
      const ext = mimeType === "image/png" ? "png" : mimeType === "image/webp" ? "webp" : "jpg";
      const artifactRef: ArtifactRef = {
        artifactId: stored.id,
        mime: stored.mimeType,
        byteSize: stored.byteSize,
        sha256: stored.sha256,
        filename: `browser-screenshot-${stored.id.slice(-8)}.${ext}`,
        downloadUrl: `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`,
      };
      delete safeBase.screenshot;
      return {
        ...safeBase,
        artifact: artifactRef,
        screenshot: artifactRef,
        ...(Array.isArray(shot.annotations) ? { annotations: shot.annotations } : {}),
      };
    }
    return safeBase;
  }

  private assertDesktopCuaTransportAllowed(nodeId: string): void {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }
    if (!conn.isSecureTransport && !this.allowInsecureDesktopCuaTransport) {
      throw new DesktopCuaHubError(
        "INSECURE_TRANSPORT_BLOCKED",
        `Refusing Desktop CUA RPC on non-loopback cleartext WebSocket for node "${nodeId}" (remote=${conn.remoteAddress ?? "unknown"}); connect via wss:// / TLS or explicitly enable allowInsecureDesktopCuaTransport (profile hub.allowInsecureDesktopCuaTransport, --allow-insecure-desktop-cua-transport, or NOUS_ALLOW_INSECURE_DESKTOP_CUA_TRANSPORT=1)`,
      );
    }
  }

  private async callDesktopCuaRpc<T = unknown>(
    nodeId: string,
    method:
      | "computer.capabilities"
      | "computer.apps"
      | "computer.windows"
      | "computer.preflight"
      | "computer.snapshot"
      | "computer.screenshot"
      | "computer.action",
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    if (method !== "computer.capabilities") {
      this.assertDesktopCuaTransportAllowed(nodeId);
    }
    return this.callNodeRpc<T>(nodeId, method, params, opts);
  }

  private materializeDesktopCuaScreenshot(
    rawResult: unknown,
    opts: { nodeId: string; sessionId?: string; baseUrl?: string; ttlMs?: number },
  ): DesktopCuaMaterializedScreenshot {
    const parsed = DesktopCuaScreenshotResultSchema.parse(rawResult);
    const data = Buffer.from(parsed.base64, "base64");
    if (data.byteLength > DESKTOP_CUA_MAX_SCREENSHOT_BYTES) {
      throw new Error(
        `INVALID_ARGUMENT: Desktop CUA screenshot payload (${data.byteLength} bytes) exceeds ${DESKTOP_CUA_MAX_SCREENSHOT_BYTES} byte limit`,
      );
    }
    const ttlMs = opts.ttlMs ?? DESKTOP_CUA_SCREENSHOT_ARTIFACT_TTL_MS;
    const stored = this.artifacts.put({
      data,
      mimeType: parsed.mimeType,
      ...(opts.sessionId ? { sessionId: opts.sessionId } : {}),
      ttlMs,
    });
    const token = this.artifacts.signToken(stored.id, ttlMs);
    const effectiveBaseUrl = opts.baseUrl ?? this.baseUrl;
    const ext = parsed.mimeType === "image/png" ? "png" : "jpg";
    const filename = `desktop-cua-${stored.id.slice(-8)}.${ext}`;
    const downloadUrl = `${effectiveBaseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(token)}`;
    const artifactRef: ArtifactRef = {
      artifactId: stored.id,
      mime: stored.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      filename,
      downloadUrl,
    };
    return {
      nodeId: opts.nodeId,
      screenshotId: parsed.screenshotId,
      windowId: parsed.windowId,
      app: parsed.app,
      artifact: artifactRef,
      artifactId: artifactRef.artifactId,
      mime: artifactRef.mime,
      mimeType: parsed.mimeType,
      byteSize: stored.byteSize,
      sha256: stored.sha256,
      filename,
      downloadUrl,
      expiresAt: stored.expiresAt,
      imageSizePx: parsed.imageSizePx,
      windowBoundsLogical: parsed.windowBoundsLogical,
      dpiScale: parsed.dpiScale,
      redactedRegionsCount: parsed.redactedRegionsCount,
      ...(parsed.borderShown !== undefined ? { borderShown: parsed.borderShown } : {}),
      ...(parsed.captureBackend !== undefined ? { captureBackend: parsed.captureBackend } : {}),
    };
  }

  private enrichRolloverEventPayload(
    sessionId: string,
    rawPayload: unknown,
  ): Record<string, unknown> {
    const raw =
      rawPayload && typeof rawPayload === "object" && !Array.isArray(rawPayload)
        ? (rawPayload as Record<string, unknown>)
        : {};
    const fromSessionId =
      typeof raw.fromSessionId === "string" && raw.fromSessionId.trim().length > 0
        ? raw.fromSessionId.trim()
        : sessionId;
    const toSessionId =
      typeof raw.toSessionId === "string" && raw.toSessionId.trim().length > 0
        ? raw.toSessionId.trim()
        : typeof raw.successorSessionId === "string" && raw.successorSessionId.trim().length > 0
          ? raw.successorSessionId.trim()
          : undefined;
    const fromSess = this.orchestrator.getSession(fromSessionId);
    const successorSess = toSessionId ? this.orchestrator.getSession(toSessionId) : null;
    let chain: ReturnType<CoreOrchestrator["getSessionRolloverChain"]> | null = null;
    try {
      chain = this.orchestrator.getSessionRolloverChain(toSessionId ?? fromSessionId);
    } catch {
      chain = null;
    }
    const logicalLaneId =
      chain?.logicalLaneId ??
      (typeof raw.logicalLaneId === "string" && raw.logicalLaneId.trim().length > 0
        ? raw.logicalLaneId.trim()
        : undefined) ??
      successorSess?.logicalLaneId ??
      fromSess?.logicalLaneId ??
      fromSessionId;
    const generationIndex =
      (toSessionId
        ? chain?.generations.find((g) => g.sessionId === toSessionId)?.generationIndex
        : undefined) ??
      (chain ? Math.max(1, chain.generations.length) : 2);
    const rolloverCount = chain?.rolloverCount ?? Math.max(1, generationIndex - 1);
    const rootSessionId =
      successorSess?.rootSessionId ??
      (typeof raw.newRootSessionId === "string" && raw.newRootSessionId.trim().length > 0
        ? raw.newRootSessionId.trim()
        : undefined) ??
      fromSess?.rootSessionId ??
      fromSessionId;
    const rolloverReason =
      typeof raw.rolloverReason === "string" && raw.rolloverReason.trim().length > 0
        ? raw.rolloverReason.trim()
        : typeof raw.reason === "string" && raw.reason.trim().length > 0
          ? raw.reason.trim()
          : "hard_rollover";
    const rawContinuityBrief =
      typeof raw.continuityBrief === "string"
        ? raw.continuityBrief
        : (successorSess?.continuityBrief ?? fromSess?.continuityBrief ?? "");
    const continuityBrief = rawContinuityBrief ? redactSecrets(rawContinuityBrief) : "";
    const workstreamId =
      (typeof raw.workstreamId === "string" && raw.workstreamId.trim().length > 0
        ? raw.workstreamId.trim()
        : undefined) ??
      successorSess?.workstreamId ??
      fromSess?.workstreamId ??
      undefined;

    return {
      ...raw,
      fromSessionId,
      ...(toSessionId ? { toSessionId, successorSessionId: toSessionId } : {}),
      logicalLaneId,
      generationIndex,
      rolloverReason,
      continuityBrief,
      rolloverCount,
      rootSessionId,
      ...(workstreamId ? { workstreamId } : {}),
    };
  }

  private redactBriefText(text: string): string {
    return redactContinuitySecrets(redactSecrets(text));
  }

  private redactSessionContinuityBrief(session: SessionRecord): SessionRecord {
    if (!session.continuityBrief) return session;
    const redacted = this.redactBriefText(session.continuityBrief);
    if (redacted === session.continuityBrief) return session;
    return { ...session, continuityBrief: redacted };
  }

  private redactRolloverChainContinuityBriefs(
    chain: RolloverChainResponse,
  ): RolloverChainResponse {
    return {
      ...chain,
      generations: chain.generations.map((g) =>
        g.continuityBrief
          ? { ...g, continuityBrief: this.redactBriefText(g.continuityBrief) }
          : g,
      ),
    };
  }

  private redactTaskTraceContinuityBriefs(trace: TaskTraceResponse): TaskTraceResponse {
    return {
      ...trace,
      bots: trace.bots.map((bot) => ({
        ...bot,
        sessions: bot.sessions.map((sess) =>
          sess.continuityBrief
            ? { ...sess, continuityBrief: this.redactBriefText(sess.continuityBrief) }
            : sess,
        ),
      })),
    };
  }

  private mergeLiveSessionUsage(session: SessionRecord): SessionRecord {
    const safeSession = this.redactSessionContinuityBrief(session);
    const live = this.orchestrator.getLiveStepUsage(safeSession.id);
    if (!live) return safeSession;
    const basePeak =
      safeSession.peakContextTokens > 0
        ? safeSession.peakContextTokens
        : Math.max(0, safeSession.lastTurnContextTokens ?? 0);
    const mergedPeak = Math.max(
      basePeak,
      live.currentContextTokens,
      live.peakContextTokens ?? 0,
    );
    return {
      ...safeSession,
      totalInputTokens: safeSession.totalInputTokens + live.inputTokens,
      totalCachedTokens: safeSession.totalCachedTokens + live.cachedTokens,
      totalOutputTokens: safeSession.totalOutputTokens + live.outputTokens,
      lastTurnInputTokens: live.inputTokens > 0 ? live.inputTokens : safeSession.lastTurnInputTokens,
      lastTurnContextTokens:
        live.currentContextTokens > 0 ? live.currentContextTokens : safeSession.lastTurnContextTokens,
      peakContextTokens: mergedPeak,
    };
  }

  private redactToolOutputString(raw: string): string {
    const textRedacted = redactSecrets(raw);
    const trimmed = raw.trim();
    if (
      (trimmed.startsWith("{") || trimmed.startsWith("[")) &&
      /"(?:set-)?cookie"|"(?:proxy-)?authorization"|"x-(?:api-key|auth-token)"/i.test(textRedacted)
    ) {
      try {
        const parsed = JSON.parse(raw) as unknown;
        return JSON.stringify(redactUnknownPayload(parsed));
      } catch {
        // Fall through to text-level redaction if malformed JSON
      }
    }
    return textRedacted;
  }

  private enrichIncomingTurnEvent(sessionId: string, event: CanonicalTurnEvent): CanonicalTurnEvent {
    if (event.type === "tool_start") {
      const toolCategory: ToolCategory = event.toolCategory ?? classifyToolCategory(event.name);
      let callMap = this.toolCallCategoriesBySession.get(sessionId);
      if (!callMap) {
        callMap = new Map<string, ToolCategory>();
        this.toolCallCategoriesBySession.set(sessionId, callMap);
      }
      if (callMap.size > 256) {
        const oldestKey = callMap.keys().next().value;
        if (oldestKey !== undefined) callMap.delete(oldestKey);
      }
      callMap.set(event.callId, toolCategory);

      const inputLinkage =
        toolCategory === "delegate" ? extractDelegationLinkageFromRaw(event.input) : {};
      const delegatedSessionId = event.delegatedSessionId ?? inputLinkage.delegatedSessionId;
      const batchId = event.batchId ?? inputLinkage.batchId;
      return {
        ...event,
        name: redactSecrets(event.name),
        input: redactUnknownPayload(sanitizeDesktopCuaToolInput(event.name, event.input)),
        toolCategory,
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
      };
    }

    if (event.type === "tool_end") {
      const callMap = this.toolCallCategoriesBySession.get(sessionId);
      const cachedCategory = callMap?.get(event.callId);
      callMap?.delete(event.callId);

      const outputLinkage = extractDelegationLinkageFromRaw(event.output);
      const hasDelegationLinkage = Boolean(
        event.delegatedSessionId ||
          event.batchId ||
          outputLinkage.delegatedSessionId ||
          outputLinkage.batchId,
      );
      const toolCategory: ToolCategory | undefined =
        event.toolCategory ?? cachedCategory ?? (hasDelegationLinkage ? "delegate" : undefined);
      const delegatedSessionId = event.delegatedSessionId ?? outputLinkage.delegatedSessionId;
      const batchId = event.batchId ?? outputLinkage.batchId;
      const redactedOutput =
        typeof event.output === "string"
          ? this.redactToolOutputString(event.output)
          : JSON.stringify(redactUnknownPayload(event.output));
      return {
        ...event,
        output: redactedOutput,
        ...(toolCategory ? { toolCategory } : {}),
        ...(delegatedSessionId ? { delegatedSessionId } : {}),
        ...(batchId ? { batchId } : {}),
      };
    }

    if (event.type === "done" || event.type === "error") {
      this.toolCallCategoriesBySession.delete(sessionId);
    }
    return event;
  }

  private wakeAffectedBatchParents(affected: AffectedBatchParent[] | undefined): void {
    if (!affected || affected.length === 0) return;
    const seen = new Set<string>();
    for (const entry of affected) {
      if (!entry.shouldWakeParent || seen.has(entry.parentSessionId)) continue;
      seen.add(entry.parentSessionId);
      this.flushQueuedChildReportsIfIdle(entry.parentSessionId);
    }
  }

  private computeWorkstreamBriefRefresh(
    sess: SessionRecord | null | undefined,
    explicitUpdate?: string,
    opts?: { isWarmFollowup?: boolean },
  ): { systemContextUpdate?: string; briefHash?: string } {
    const cleanExplicit = explicitUpdate?.trim() || undefined;
    if (!sess?.workstreamId) {
      return { systemContextUpdate: cleanExplicit };
    }
    const ws = this.orchestrator.getWorkstream(sess.workstreamId);
    if (!ws || ws.status !== "active") {
      return { systemContextUpdate: cleanExplicit };
    }
    const currentHash = sha256Utf8(ws.briefMd);
    const prevHash = this.sessionBriefHashes.get(sess.id);
    const isWarm = opts?.isWarmFollowup ?? sess.turnCount >= 1;
    if (isWarm && prevHash !== undefined && prevHash !== currentHash) {
      const briefBody =
        sess.contextMode === "minimal"
          ? extractMinimalBriefExcerpt(ws.briefMd, 600) || "_(empty)_"
          : ws.briefMd.trim() || "_(empty)_";
      const briefDelta = [
        `Workstream "${ws.title}" (${ws.id}) briefMd was updated since your previous turn:`,
        "",
        briefBody,
      ].join("\n");
      return {
        systemContextUpdate: cleanExplicit ? `${cleanExplicit}\n\n${briefDelta}` : briefDelta,
        briefHash: currentHash,
      };
    }
    return { systemContextUpdate: cleanExplicit, briefHash: currentHash };
  }

  private submitTurnWithBriefRefresh(
    params: Parameters<CoreOrchestrator["submitTurn"]>[0],
  ): ReturnType<CoreOrchestrator["submitTurn"]> {
    const sess = this.orchestrator.getSession(params.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, params.systemContextUpdate);
    const receipt = this.orchestrator.submitTurn({
      ...params,
      ...(refresh.systemContextUpdate ? { systemContextUpdate: refresh.systemContextUpdate } : {}),
    });
    if (refresh.briefHash) {
      this.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
    }
    return receipt;
  }

  private async submitTurnWithBriefRefreshAsync(
    params: Parameters<CoreOrchestrator["submitTurn"]>[0],
  ): Promise<ReturnType<CoreOrchestrator["submitTurn"]>> {
    const sess = this.orchestrator.getSession(params.sessionId);
    const refresh = this.computeWorkstreamBriefRefresh(sess, params.systemContextUpdate);
    const receipt = await this.orchestrator.submitTurnAsync({
      ...params,
      ...(refresh.systemContextUpdate ? { systemContextUpdate: refresh.systemContextUpdate } : {}),
    });
    if (refresh.briefHash) {
      this.sessionBriefHashes.set(receipt.sessionId, refresh.briefHash);
    }
    return receipt;
  }

  private validateDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
    batchNewWorktreeKeys?: Set<string>,
  ): void {
    const targetBotRef = String(task.targetBot ?? "").trim();
    const prompt = String(task.prompt ?? "").trim();
    if (!targetBotRef || !prompt) {
      throw new GuardrailError("INVALID_DELEGATION", "targetBot and prompt are required");
    }
    const targetBot = this.orchestrator.getBotByNameOrId(targetBotRef);
    if (!targetBot) {
      throw new GuardrailError("BOT_NOT_FOUND", `Unknown targetBot: ${targetBotRef}`);
    }

    if (task.contextMode !== undefined) {
      SessionContextModeSchema.parse(task.contextMode);
    }
    if (
      task.worktreeMode !== undefined &&
      task.worktreeMode !== "new_worktree" &&
      task.worktreeMode !== "existing_worktree" &&
      task.worktreeMode !== "main_checkout"
    ) {
      throw new GuardrailError("INVALID_WORKTREE_MODE", `Invalid worktreeMode: ${String(task.worktreeMode)}`);
    }

    const effectiveWorkstreamId =
      task.workstreamId !== undefined
        ? task.workstreamId.trim() || null
        : (callerSess.workstreamId ?? null);

    if (effectiveWorkstreamId) {
      const ws = this.orchestrator.getWorkstream(effectiveWorkstreamId);
      if (!ws) {
        throw new GuardrailError("WORKSTREAM_NOT_FOUND", `Unknown workstream: ${effectiveWorkstreamId}`);
      }
      if (ws.status === "archived") {
        throw new GuardrailError(
          "WORKSTREAM_ARCHIVED",
          `Workstream ${effectiveWorkstreamId} is archived; reopen it before delegating`,
        );
      }
    }

    const requestedTargetSessionId =
      typeof task.targetSessionId === "string" ? task.targetSessionId.trim() : "";
    if (requestedTargetSessionId) {
      const existingTarget = this.orchestrator.getSession(requestedTargetSessionId);
      if (!existingTarget) {
        throw new GuardrailError("SESSION_NOT_FOUND", `SESSION_NOT_FOUND: Unknown targetSessionId ${requestedTargetSessionId}`);
      }
      if (existingTarget.status === "closed") {
        throw new GuardrailError("SESSION_CLOSED", `Session ${existingTarget.id} is closed`);
      }
      if (existingTarget.botId !== targetBot.id) {
        throw new GuardrailError(
          "FORBIDDEN_SESSION_SCOPE",
          `targetSessionId ${existingTarget.id} does not belong to bot ${targetBot.name}`,
        );
      }
      const sameRootTree = callerSess.rootSessionId === existingTarget.rootSessionId;
      const sameWorkstream =
        Boolean(callerSess.workstreamId) && callerSess.workstreamId === existingTarget.workstreamId;
      if (!sameRootTree && !sameWorkstream) {
        throw new GuardrailError(
          "FORBIDDEN_SESSION_SCOPE",
          `FORBIDDEN_SESSION_SCOPE: targetSessionId "${existingTarget.id}" is outside the caller's session tree (root=${callerSess.rootSessionId}) and workstream (${callerSess.workstreamId ?? "none"}).`,
        );
      }
      const targetNode = this.orchestrator.getNode(existingTarget.nodeId);
      if (!targetNode) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${existingTarget.nodeId}`);
      }
      if (!this.isNodeConnected(existingTarget.nodeId) && targetNode.status !== "online") {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${existingTarget.nodeId}" is offline; cannot delegate to session ${existingTarget.id}.`,
        );
      }
      if (targetBot.tokenBudgetPerRoot > 0) {
        const rootTokens = this.orchestrator.getRootTreeTokenUsage(existingTarget.rootSessionId);
        if (rootTokens >= targetBot.tokenBudgetPerRoot) {
          throw new GuardrailError(
            "ROOT_TOKEN_BUDGET_EXCEEDED",
            `Root session ${existingTarget.rootSessionId} exceeded token budget (${rootTokens}/${targetBot.tokenBudgetPerRoot})`,
          );
        }
      }
      return;
    }

    // Creating a new child session: pre-validate depth, cycle, root token budget, node, and worktree args
    const nextDepth = callerSess.delegationDepth + 1;
    if (nextDepth > targetBot.maxDelegationDepth) {
      throw new GuardrailError(
        "MAX_DELEGATION_DEPTH_EXCEEDED",
        `Delegation depth ${nextDepth} exceeds bot limit ${targetBot.maxDelegationDepth}`,
      );
    }

    if (task.entityKey) {
      let cursor: SessionRecord | null = callerSess;
      while (cursor) {
        if (cursor.botId === targetBot.id && cursor.entityKey === task.entityKey) {
          throw new GuardrailError(
            "DELEGATION_CYCLE_DETECTED",
            `Cycle detected: bot=${targetBot.id} entity=${task.entityKey} already active in ancestor chain`,
          );
        }
        cursor = cursor.parentSessionId ? this.orchestrator.getSession(cursor.parentSessionId) : null;
      }
    }

    if (targetBot.tokenBudgetPerRoot > 0) {
      const rootTokens = this.orchestrator.getRootTreeTokenUsage(callerSess.rootSessionId);
      if (rootTokens >= targetBot.tokenBudgetPerRoot) {
        throw new GuardrailError(
          "ROOT_TOKEN_BUDGET_EXCEEDED",
          `Root session ${callerSess.rootSessionId} used ${rootTokens} effective tokens >= budget ${targetBot.tokenBudgetPerRoot}`,
        );
      }
    }

    if (typeof task.branch === "string" && task.branch.trim()) {
      assertValidGitRefArg(task.branch.trim(), "branch");
    }
    if (typeof task.baseRef === "string" && task.baseRef.trim()) {
      assertValidGitRefArg(task.baseRef.trim(), "baseRef");
    }

    const explicitProjectRef = typeof task.projectId === "string" ? task.projectId.trim() : "";
    const effectiveProjectRef =
      explicitProjectRef ||
      ((task.createWorktree || task.worktreeMode) && targetBot.defaultProjectId
        ? targetBot.defaultProjectId
        : "");

    if (effectiveProjectRef) {
      const project = this.resolveProjectByIdOrName(effectiveProjectRef);
      if (!project) {
        throw new GuardrailError("PROJECT_NOT_FOUND", `PROJECT_NOT_FOUND: Unknown project ${effectiveProjectRef}`);
      }
      const requestedNodeId = typeof task.nodeId === "string" ? task.nodeId.trim() : "";
      if (requestedNodeId && requestedNodeId !== project.nodeId) {
        throw new GuardrailError(
          "NODE_MISMATCH",
          `NODE_MISMATCH: Project "${project.name}" (${project.id}) lives on node "${project.nodeId}", not "${requestedNodeId}".`,
        );
      }
      const node = this.orchestrator.getNode(project.nodeId);
      if (!node) {
        throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${project.nodeId}`);
      }
      const wtMode: "new_worktree" | "existing_worktree" | "main_checkout" =
        task.worktreeMode ??
        (task.createWorktree
          ? "new_worktree"
          : task.worktreePath?.trim()
            ? "existing_worktree"
            : "new_worktree");

      if (wtMode === "new_worktree") {
        if (!this.isNodeConnected(project.nodeId)) {
          throw new GuardrailError(
            "NODE_OFFLINE",
            `Target node "${project.nodeId}" is offline; cannot create worktree.`,
          );
        }
        const effectiveBaseRef = task.baseRef?.trim() || project.defaultBranch;
        assertValidGitRefArg(effectiveBaseRef, "baseRef");
        if (task.worktreePath?.trim()) {
          if (!isUnderRemoteRoot(node.platform, task.worktreePath.trim(), node.allowedRoots)) {
            throw new GuardrailError(
              "PATH_OUTSIDE_ALLOWED_ROOTS",
              `Worktree path "${task.worktreePath.trim()}" is outside allowedRoots for node "${node.id}".`,
            );
          }
          if (batchNewWorktreeKeys) {
            const pathKey = `path::${node.id}::${normalizeRemotePath(node.platform, task.worktreePath.trim())}`;
            if (batchNewWorktreeKeys.has(pathKey)) {
              throw new GuardrailError(
                "DUPLICATE_WORKTREE_TARGET",
                `Duplicate worktreePath "${task.worktreePath.trim()}" in delegation batch`,
              );
            }
            batchNewWorktreeKeys.add(pathKey);
          }
        }
        if (batchNewWorktreeKeys && task.branch?.trim()) {
          const branchKey = `branch::${node.id}::${normalizeRemotePath(node.platform, project.repoPath)}::${task.branch.trim()}`;
          if (batchNewWorktreeKeys.has(branchKey)) {
            throw new GuardrailError(
              "DUPLICATE_WORKTREE_BRANCH",
              `Duplicate branch "${task.branch.trim()}" in delegation batch`,
            );
          }
          batchNewWorktreeKeys.add(branchKey);
        }
      } else if (wtMode === "existing_worktree") {
        if (!this.isNodeConnected(project.nodeId) && node.status !== "online") {
          throw new GuardrailError(
            "NODE_OFFLINE",
            `Target node "${project.nodeId}" is offline; cannot delegate.`,
          );
        }
        let targetPath = task.worktreePath?.trim();
        if (!targetPath && effectiveWorkstreamId) {
          const activeLedger = this.orchestrator.listWorktrees({
            workstreamId: effectiveWorkstreamId,
            projectId: project.id,
            status: "active",
          });
          const requestedBranch = task.branch?.trim();
          const matchedLedger =
            (requestedBranch ? activeLedger.find((w) => w.branch === requestedBranch) : undefined) ??
            activeLedger[0];
          if (matchedLedger) targetPath = matchedLedger.worktreePath;
        }
        if (!targetPath) {
          throw new GuardrailError("MISSING_WORKTREE_PATH", "worktreePath is required for existing_worktree mode");
        }
        if (!isUnderRemoteRoot(node.platform, targetPath, node.allowedRoots)) {
          throw new GuardrailError(
            "PATH_OUTSIDE_ALLOWED_ROOTS",
            `Worktree path "${targetPath}" is outside allowedRoots for node "${node.id}".`,
          );
        }
      } else if (!this.isNodeConnected(project.nodeId) && node.status !== "online") {
        throw new GuardrailError(
          "NODE_OFFLINE",
          `Target node "${project.nodeId}" is offline; cannot delegate.`,
        );
      }
      return;
    }

    const targetNodeId =
      typeof task.nodeId === "string" && task.nodeId.trim()
        ? task.nodeId.trim()
        : targetBot.defaultNodeId;
    const node = this.orchestrator.getNode(targetNodeId);
    if (!node) {
      throw new GuardrailError("NODE_NOT_FOUND", `Unknown node: ${targetNodeId}`);
    }
    if (!this.isNodeConnected(targetNodeId) && node.status !== "online") {
      throw new GuardrailError(
        "NODE_OFFLINE",
        `Target node "${targetNodeId}" is offline; cannot delegate to bot "${targetBot.name}".`,
      );
    }
  }

  private async prepareDelegatedTask(
    callerSess: SessionRecord,
    task: DelegatedTaskInput,
  ): Promise<{
    targetBot: BotRecord;
    childSess: SessionRecord;
    prompt: string;
    cwd: string;
    useSandbox: boolean;
    createdNewSession: boolean;
    createdNewWorktree?: {
      nodeId: string;
      repoPath: string;
      worktreePath: string;
      worktreeId: string;
    };
  }> {
    const targetBotRef = String(task.targetBot ?? "").trim();
    const prompt = String(task.prompt ?? "").trim();
    if (!targetBotRef || !prompt) {
      throw new Error("targetBot and prompt are required");
    }
    const targetBot = this.orchestrator.getBotByNameOrId(targetBotRef);
    if (!targetBot) {
      throw new Error(`Unknown targetBot: ${targetBotRef}`);
    }

    const effectiveWorkstreamId =
      task.workstreamId !== undefined
        ? task.workstreamId.trim() || null
        : (callerSess.workstreamId ?? null);
    const contextMode: SessionContextMode | undefined =
      task.contextMode !== undefined ? SessionContextModeSchema.parse(task.contextMode) : undefined;
    const stageTag = typeof task.stageTag === "string" && task.stageTag.trim() ? task.stageTag.trim() : undefined;

    let childSess: SessionRecord | null = null;
    let createdNewSession = false;
    let createdNewWorktree:
      | { nodeId: string; repoPath: string; worktreePath: string; worktreeId: string }
      | undefined;
    const requestedTargetSessionId =
      typeof task.targetSessionId === "string" ? task.targetSessionId.trim() : "";
    if (requestedTargetSessionId) {
      const existingTarget = this.orchestrator.getSession(requestedTargetSessionId);
      if (!existingTarget) {
        throw new Error(`SESSION_NOT_FOUND: Unknown targetSessionId ${requestedTargetSessionId}`);
      }
      if (existingTarget.botId !== targetBot.id) {
        throw new Error(`targetSessionId ${existingTarget.id} does not belong to bot ${targetBot.name}`);
      }
      const sameRootTree = callerSess.rootSessionId === existingTarget.rootSessionId;
      const sameWorkstream =
        Boolean(callerSess.workstreamId) && callerSess.workstreamId === existingTarget.workstreamId;
      if (!sameRootTree && !sameWorkstream) {
        throw new Error(
          `FORBIDDEN_SESSION_SCOPE: targetSessionId "${existingTarget.id}" is outside the caller's session tree (root=${callerSess.rootSessionId}) and workstream (${callerSess.workstreamId ?? "none"}).`,
        );
      }
      childSess = existingTarget;
    }

    let resolvedCwd: string | undefined =
      typeof task.cwd === "string" && task.cwd.trim() ? task.cwd.trim() : undefined;

    if (!childSess) {
      const explicitProjectRef = typeof task.projectId === "string" ? task.projectId.trim() : "";
      const effectiveProjectRef =
        explicitProjectRef ||
        ((task.createWorktree || task.worktreeMode) && targetBot.defaultProjectId
          ? targetBot.defaultProjectId
          : "");

      if (effectiveProjectRef) {
        const project = this.resolveProjectByIdOrName(effectiveProjectRef);
        if (!project) {
          throw new Error(`PROJECT_NOT_FOUND: Unknown project ${effectiveProjectRef}`);
        }
        const requestedNodeId = typeof task.nodeId === "string" ? task.nodeId.trim() : "";
        if (requestedNodeId && requestedNodeId !== project.nodeId) {
          throw new Error(
            `NODE_MISMATCH: Project "${project.name}" (${project.id}) lives on node "${project.nodeId}", not "${requestedNodeId}".`,
          );
        }
        const wtMode: "new_worktree" | "existing_worktree" | "main_checkout" =
          task.worktreeMode ??
          (task.createWorktree
            ? "new_worktree"
            : task.worktreePath?.trim()
              ? "existing_worktree"
              : "new_worktree");

        const provisioned = await this.provisionProjectWorktree({
          project,
          mode: wtMode,
          workstreamId: effectiveWorkstreamId,
          branch: task.branch,
          baseRef: task.baseRef,
          worktreePath: task.worktreePath,
          titleHint: stageTag ?? targetBot.name,
        });

        if (wtMode === "new_worktree") {
          createdNewWorktree = {
            nodeId: project.nodeId,
            repoPath: project.repoPath,
            worktreePath: provisioned.worktreePath,
            worktreeId: provisioned.worktreeId,
          };
        }

        try {
          childSess = this.orchestrator.createSession({
            botId: targetBot.id,
            nodeId: project.nodeId,
            parentSessionId: callerSess.id,
            entityKey: typeof task.entityKey === "string" ? task.entityKey : undefined,
            projectId: project.id,
            workstreamId: effectiveWorkstreamId,
            stageTag,
            contextMode,
            worktreeId: provisioned.worktreeId,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
          });
          createdNewSession = true;
        } catch (err) {
          if (createdNewWorktree) {
            await this.callNodeRpc(
              createdNewWorktree.nodeId,
              "worktree.remove",
              {
                repoPath: createdNewWorktree.repoPath,
                worktreePath: createdNewWorktree.worktreePath,
                force: true,
              },
              { priority: "normal", timeoutMs: 15_000 },
            ).catch(() => undefined);
            this.orchestrator.markWorktreeStatus(createdNewWorktree.worktreeId, "cleaned");
          }
          throw err;
        }
        resolvedCwd = resolvedCwd ?? provisioned.worktreePath;
      } else {
        childSess = this.orchestrator.createSession({
          botId: targetBot.id,
          nodeId: typeof task.nodeId === "string" && task.nodeId.trim() ? task.nodeId.trim() : targetBot.defaultNodeId,
          parentSessionId: callerSess.id,
          entityKey: typeof task.entityKey === "string" ? task.entityKey : undefined,
          workstreamId: effectiveWorkstreamId,
          stageTag,
          contextMode,
          worktreeId: typeof task.worktreeId === "string" ? task.worktreeId : undefined,
          worktreePath: typeof task.worktreePath === "string" ? task.worktreePath : undefined,
          branchName: typeof task.branch === "string" ? task.branch : undefined,
        });
        createdNewSession = true;
        resolvedCwd = resolvedCwd ?? (typeof task.worktreePath === "string" && task.worktreePath.trim() ? task.worktreePath.trim() : undefined);
      }
    } else if (!resolvedCwd && childSess.worktreePath?.trim()) {
      resolvedCwd = childSess.worktreePath.trim();
    }

    // Never check remote bot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
    const cwd =
      resolvedCwd ||
      targetBot.homeDir.trim() ||
      this.sessionLastCwd.get(callerSess.id) ||
      this.defaultCwd ||
      process.cwd();
    const useSandbox =
      typeof task.useSandbox === "boolean" ? task.useSandbox : this.defaultUseSandbox;

    return {
      targetBot,
      childSess,
      prompt,
      cwd,
      useSandbox,
      createdNewSession,
      ...(createdNewWorktree ? { createdNewWorktree } : {}),
    };
  }

  /**
   * [BE-NEW-P1-6] Best-effort cleanup for a prepared delegated task whose turn submission
   * or sibling preparation failed: removes any newly created remote worktree (and marks its
   * SQLite ledger row cleaned) and deletes any newly created orphan child session.
   */
  private async rollbackPreparedTask(prepared: {
    childSess: SessionRecord;
    createdNewSession: boolean;
    createdNewWorktree?: {
      nodeId: string;
      repoPath: string;
      worktreePath: string;
      worktreeId: string;
    };
  }): Promise<void> {
    if (prepared.createdNewWorktree) {
      await this.callNodeRpc(
        prepared.createdNewWorktree.nodeId,
        "worktree.remove",
        {
          repoPath: prepared.createdNewWorktree.repoPath,
          worktreePath: prepared.createdNewWorktree.worktreePath,
          force: true,
        },
        { priority: "normal", timeoutMs: 15_000 },
      ).catch(() => undefined);
      try {
        this.orchestrator.markWorktreeStatus(prepared.createdNewWorktree.worktreeId, "cleaned");
      } catch {
        // Ignore secondary worktree ledger cleanup error during rollback
      }
    }
    if (prepared.createdNewSession) {
      try {
        this.orchestrator.deleteSession(prepared.childSess.id);
      } catch {
        // Ignore secondary session cleanup error during rollback
      }
      this.cleanupDeletedSessionMemory(prepared.childSess.id);
    }
  }

  private extractBindingChannelMeta(meta: Record<string, unknown>): Record<string, unknown> | undefined {
    return meta.channelMeta && typeof meta.channelMeta === "object" && !Array.isArray(meta.channelMeta)
      ? (meta.channelMeta as Record<string, unknown>)
      : undefined;
  }

  private resolveTurnArtifacts(
    rawArtifacts: unknown[] | undefined,
    reqBaseUrl?: string,
    opts: { skipUnknown?: boolean } = {},
  ): ArtifactRef[] {
    if (!Array.isArray(rawArtifacts) || rawArtifacts.length === 0) return [];
    const baseUrl =
      reqBaseUrl ??
      (this.boundPort > 0 || this.configuredPublicBaseUrl ? this.baseUrl : undefined);
    const resolved: ArtifactRef[] = [];

    for (const item of rawArtifacts) {
      let artifactId = "";
      let filename: string | undefined;
      let providedUrl: string | undefined;
      let rawObj: Record<string, unknown> | null = null;

      if (typeof item === "string") {
        artifactId = item.trim();
      } else if (item && typeof item === "object") {
        rawObj = item as Record<string, unknown>;
        artifactId = typeof rawObj.artifactId === "string" ? rawObj.artifactId.trim() : "";
        filename = typeof rawObj.filename === "string" ? rawObj.filename : undefined;
        providedUrl = typeof rawObj.downloadUrl === "string" ? rawObj.downloadUrl : undefined;
      }

      if (!artifactId) {
        if (opts.skipUnknown) continue;
        throw new GuardrailError("INVALID_ARTIFACT", "Each artifact entry must include a non-empty artifactId");
      }

      const stored = this.artifacts.getMeta(artifactId);
      if (stored) {
        const downloadUrl =
          providedUrl ??
          (baseUrl
            ? `${baseUrl}/api/v1/artifacts/${encodeURIComponent(stored.id)}?token=${encodeURIComponent(this.artifacts.signToken(stored.id))}`
            : undefined);
        resolved.push(
          ArtifactRefSchema.parse({
            artifactId: stored.id,
            mime: stored.mimeType,
            byteSize: stored.byteSize,
            sha256: stored.sha256,
            ...(filename ? { filename } : {}),
            ...(downloadUrl ? { downloadUrl } : {}),
          }),
        );
        continue;
      }

      // Allow pre-validated external ArtifactRef objects even if not backed by local ArtifactStore
      if (rawObj) {
        const parsedExternal = ArtifactRefSchema.safeParse(rawObj);
        if (parsedExternal.success) {
          resolved.push(parsedExternal.data);
          continue;
        }
      }

      if (opts.skipUnknown) continue;
      throw new GuardrailError(
        "INVALID_ARTIFACT",
        `Unknown or incomplete artifact reference: ${artifactId}`,
      );
    }

    return resolved;
  }

  private rejectPendingRpcsForNode(nodeId: string, reason: string): void {
    for (const [rpcId, pending] of [...this.pendingRpcs.entries()]) {
      if (pending.nodeId !== nodeId) continue;
      this.pendingRpcs.delete(rpcId);
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  private evictDeadNode(nodeId: string, conn: ConnectedNode, reason: string): void {
    if (this.nodes.get(nodeId) === conn) {
      this.nodes.delete(nodeId);
    }
    this.orchestrator.markNodeOffline(nodeId);
    this.broadcastNodeStatus(nodeId, "offline");
    this.rejectPendingRpcsForNode(nodeId, reason);
    this.closeBrowserViewersForNode(nodeId, "node_disconnected");
    try {
      conn.ws.terminate();
    } catch {
      // Ignore socket termination errors
    }
  }

  public async callNodeRpc<T = unknown>(
    nodeId: string,
    method: string,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }

    const id = `rpc_${randomUUID().slice(0, 12)}`;
    const timeoutMs = opts.timeoutMs ?? 30_000;

    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        rejectRpc(new Error(`RPC timeout (${timeoutMs}ms) calling ${method} on ${nodeId}`));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        nodeId,
        resolve: (v) => resolveRpc(v as T),
        reject: rejectRpc,
        timer,
      });

      this.enqueueFrame(
        conn,
        opts.priority ?? "normal",
        JSON.stringify({
          jsonrpc: "2.0",
          id,
          priority: opts.priority ?? "normal",
          method,
          params,
        }),
      );
    });
  }

  public sendNodeNotification(
    nodeId: string,
    method: string,
    params: unknown,
    priority: WirePriority = "normal",
  ): boolean {
    const conn = this.nodes.get(nodeId);
    if (!conn) return false;
    this.enqueueFrame(
      conn,
      priority,
      JSON.stringify({ jsonrpc: "2.0", priority, method, params }),
    );
    return true;
  }

  // ---------- Built-in Credential-Isolated Hub Tools ----------

  private registerBuiltinControlledTools(): void {
    // L0: Read-only bilingual FTS5 + per-Bot filtered L3 skill index search (scoped by bot / workstream / all)
    this.tools.registerTool(
      {
        name: "nous_knowledge_search",
        description:
          "Search historical session_fts (Chinese/English/code) scoped to `bot` (default), `workstream`, or `all`, plus the Bot's enabled L3 skill index.",
        level: "L0",
        group: "core",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            botId: { type: "string" },
            scope: { type: "string", enum: ["bot", "workstream", "all"] },
            workstreamId: { type: "string" },
            includeArchived: { type: "boolean" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
      async (args, ctx) => {
        const query = String(args.query ?? "");
        const limit = typeof args.limit === "number" ? args.limit : 10;
        const callerSess = this.orchestrator.getSession(ctx.sessionId);
        if (!callerSess) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const scope: "bot" | "workstream" | "all" =
          args.scope === "workstream" || args.scope === "all" || args.scope === "bot"
            ? args.scope
            : "bot";
        const includeArchived =
          typeof args.includeArchived === "boolean" ? args.includeArchived : true;

        const explicitBotRecord =
          typeof args.botId === "string" && args.botId.trim()
            ? this.orchestrator.getBotByNameOrId(args.botId.trim())
            : null;
        const explicitBotId =
          explicitBotRecord?.id ??
          (typeof args.botId === "string" && args.botId.trim() ? args.botId.trim() : undefined);
        const explicitWorkstreamId =
          typeof args.workstreamId === "string" && args.workstreamId.trim()
            ? args.workstreamId.trim()
            : undefined;

        // [BE-P0-5] Strict L0 / non-owner isolation: block scope="all" and any cross-bot / cross-workstream queries
        if (ctx.permissionLevel === "L0") {
          if (scope === "all") {
            throw new Error(
              'FORBIDDEN_BY_L0_POLICY: nous_knowledge_search with scope="all" is blocked in L0 read-only sessions.',
            );
          }
          if (explicitBotId && explicitBotId !== callerSess.botId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: Cross-bot knowledge search (botId="${explicitBotId}") is blocked in L0 read-only sessions.`,
            );
          }
          if (explicitWorkstreamId) {
            if (!callerSess.workstreamId || explicitWorkstreamId !== callerSess.workstreamId) {
              throw new Error(
                `FORBIDDEN_BY_L0_POLICY: Cross-workstream knowledge search (workstreamId="${explicitWorkstreamId}") is blocked in L0 read-only sessions.`,
              );
            }
          }
          if (scope === "workstream" && !callerSess.workstreamId) {
            throw new Error(
              "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot search workstream history.",
            );
          }
        }

        const skillBotTarget =
          ctx.permissionLevel === "L0"
            ? this.resolveSessionBotTarget(ctx.sessionId)
            : explicitBotRecord
              ? this.botKnowledgeTarget(explicitBotRecord)
              : this.resolveSessionBotTarget(ctx.sessionId);

        let hits;
        if (scope === "workstream") {
          const targetWsId =
            ctx.permissionLevel === "L0"
              ? callerSess.workstreamId ?? undefined
              : explicitWorkstreamId ?? callerSess.workstreamId ?? undefined;
          hits = targetWsId
            ? this.orchestrator.searchHistory(query, limit, {
                workstreamId: targetWsId,
                ...(explicitBotId ? { botId: explicitBotId } : {}),
                includeArchived,
              })
            : [];
        } else if (scope === "all") {
          hits = this.orchestrator.searchHistory(query, limit, {
            ...(explicitBotId ? { botId: explicitBotId } : {}),
            ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
            includeArchived,
          });
        } else if (ctx.permissionLevel === "L0") {
          // [BE-NEW-P0-1] Strict L0 scope="bot" containment:
          // - Unbound L0 sessions may ONLY search their own non-archived root session tree (never owner DMs / workstreams / archived history)
          // - Workstream-bound L0 sessions are strictly locked to their own Bot + bound workstream
          if (!callerSess.workstreamId) {
            hits = this.orchestrator.searchHistory(query, limit, {
              botId: callerSess.botId,
              rootSessionId: callerSess.rootSessionId,
              includeArchived: false,
            });
          } else {
            hits = this.orchestrator.searchHistory(query, limit, {
              botId: callerSess.botId,
              workstreamId: callerSess.workstreamId,
              includeArchived,
            });
          }
        } else {
          const targetBotId = explicitBotId ?? callerSess.botId;
          hits = this.orchestrator.searchHistory(query, limit, {
            ...(targetBotId ? { botId: targetBotId } : {}),
            ...(explicitWorkstreamId ? { workstreamId: explicitWorkstreamId } : {}),
            includeArchived,
          });
        }

        const skills = this.knowledge
          .listSkillIndex(skillBotTarget)
          .filter(
            (s) =>
              s.name.toLowerCase().includes(query.toLowerCase()) ||
              s.description.toLowerCase().includes(query.toLowerCase()),
          );
        return { scope, hits, skills };
      },
    );

    // L0: Progressive on-demand L3 skill & reference loader (supports `references/*.md`)
    this.tools.registerTool(
      {
        name: "nous_knowledge_load_skill",
        description:
          "Load full SKILL.md body (+ scripts[] and references[]) or a specific on-demand reference file (`reference`) for a skill.",
        level: "L0",
        group: "core",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string" },
            reference: { type: "string" },
          },
          required: ["name"],
        },
      },
      async (args, ctx) => {
        const name = String(args.name ?? "").trim();
        const refPath = typeof args.reference === "string" ? args.reference.trim() : "";
        const target = this.resolveSessionBotTarget(ctx.sessionId);
        if (!this.isSkillAllowedForBotTarget(name, target)) {
          throw new Error(
            `FORBIDDEN_SKILL: Skill "${name}" is not enabled for this Bot's skill allowlist.`,
          );
        }
        if (refPath) {
          const ref = this.knowledge.loadSkillReference(name, refPath, target);
          if (!ref) return { found: false, name, reference: refPath };
          return { found: true, name: ref.skillName, path: ref.path, content: ref.content };
        }
        const skill = this.knowledge.loadSkill(name, target);
        if (!skill) return { found: false };
        return {
          found: true,
          name: skill.name,
          description: skill.description,
          body: skill.body,
          scripts: skill.scripts,
          references: skill.references,
          source: skill.source,
        };
      },
    );

    // L1: Cross-Bot non-blocking task delegation with workstream inheritance, worktree provisioning & monotonic permission narrowing
    this.tools.registerTool(
      {
        name: "nous_bot_delegate",
        description:
          "Delegate a task non-blocking to another Bot (on any connected Node) by creating or reusing a child session linked to the caller session. Inherits workstreamId, optionally provisions/reuses project worktrees, enforces monotonic permission narrowing, and wakes the parent when done.",
        level: "L1",
        group: "delegation",
        inputSchema: {
          type: "object",
          properties: {
            targetBot: { type: "string", description: "Target Bot ID, name, or slug" },
            prompt: { type: "string", description: "Task prompt for the delegated Bot" },
            cwd: { type: "string", description: "Optional working directory (defaults to worktree or target Bot homeDir)" },
            nodeId: { type: "string", description: "Optional override Node ID" },
            entityKey: { type: "string", description: "Optional entity key for cycle detection" },
            targetSessionId: { type: "string", description: "Optional existing child session ID to reuse" },
            workstreamId: { type: "string", description: "Optional workstream ID override (defaults to caller session workstreamId)" },
            stageTag: { type: "string", description: "Optional stage label (e.g. research, dev, bugfix, review)" },
            contextMode: { type: "string", enum: ["standard", "minimal"] },
            projectId: { type: "string", description: "Optional project ID/name to provision or attach a worktree" },
            worktreeMode: { type: "string", enum: ["new_worktree", "existing_worktree", "main_checkout"] },
            createWorktree: { type: "boolean" },
            branch: { type: "string" },
            baseRef: { type: "string" },
            worktreeId: { type: "string" },
            worktreePath: { type: "string" },
            useSandbox: { type: "boolean" },
          },
          required: ["targetBot", "prompt"],
        },
      },
      async (args, ctx) => {
        const callerSess = this.orchestrator.getSession(ctx.sessionId);
        if (!callerSess) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const prepared = await this.prepareDelegatedTask(callerSess, {
          targetBot: String(args.targetBot ?? ""),
          prompt: String(args.prompt ?? ""),
          cwd: typeof args.cwd === "string" ? args.cwd : undefined,
          nodeId: typeof args.nodeId === "string" ? args.nodeId : undefined,
          entityKey: typeof args.entityKey === "string" ? args.entityKey : undefined,
          targetSessionId: typeof args.targetSessionId === "string" ? args.targetSessionId : undefined,
          workstreamId: typeof args.workstreamId === "string" ? args.workstreamId : undefined,
          stageTag: typeof args.stageTag === "string" ? args.stageTag : undefined,
          contextMode:
            args.contextMode === "standard" || args.contextMode === "minimal"
              ? args.contextMode
              : undefined,
          projectId: typeof args.projectId === "string" ? args.projectId : undefined,
          worktreeMode:
            args.worktreeMode === "new_worktree" ||
            args.worktreeMode === "existing_worktree" ||
            args.worktreeMode === "main_checkout"
              ? args.worktreeMode
              : undefined,
          createWorktree: typeof args.createWorktree === "boolean" ? args.createWorktree : undefined,
          branch: typeof args.branch === "string" ? args.branch : undefined,
          baseRef: typeof args.baseRef === "string" ? args.baseRef : undefined,
          worktreeId: typeof args.worktreeId === "string" ? args.worktreeId : undefined,
          worktreePath: typeof args.worktreePath === "string" ? args.worktreePath : undefined,
          useSandbox: typeof args.useSandbox === "boolean" ? args.useSandbox : undefined,
        });

        let receipt;
        try {
          receipt = await this.submitTurnWithBriefRefreshAsync({
            callerId: `delegate:${ctx.sessionId}`,
            requestId: `del_${randomUUID().slice(0, 12)}`,
            sessionId: prepared.childSess.id,
            userPrompt: prepared.prompt,
            cwd: prepared.cwd,
            permissionLevel: ctx.permissionLevel,
            useSandbox: prepared.useSandbox,
          });
        } catch (err) {
          await this.rollbackPreparedTask(prepared);
          throw err;
        }

        return {
          toolCategory: "delegate" as const,
          delegatedSessionId: receipt.sessionId,
          childSessionId: receipt.sessionId,
          runId: receipt.runId,
          jobId: receipt.jobId,
          targetBotId: prepared.targetBot.id,
          targetBotName: prepared.targetBot.name,
          targetNodeId: prepared.childSess.nodeId,
          delegationDepth: prepared.childSess.delegationDepth,
          workstreamId: prepared.childSess.workstreamId,
          stageTag: prepared.childSess.stageTag,
          contextMode: prepared.childSess.contextMode,
          ...(prepared.childSess.projectId ? { projectId: prepared.childSess.projectId } : {}),
          ...(prepared.childSess.worktreeId ? { worktreeId: prepared.childSess.worktreeId } : {}),
          ...(prepared.childSess.worktreePath ? { worktreePath: prepared.childSess.worktreePath } : {}),
          ...(prepared.childSess.branchName ? { branchName: prepared.childSess.branchName } : {}),
        };
      },
    );

    // L1: Batch parallel fan-out delegation with barrier wake policy (`wait_all_or_error` | `wait_all` | `immediate`)
    this.tools.registerTool(
      {
        name: "nous_bot_delegate_batch",
        description:
          "Fan out multiple delegated Bot tasks in parallel as a coordinated batch. Controls parent wakeup with `wakePolicy` (`wait_all_or_error` default, `wait_all`, or `immediate`) and enforces monotonic permission narrowing.",
        level: "L1",
        group: "delegation",
        inputSchema: {
          type: "object",
          properties: {
            tasks: {
              type: "array",
              minItems: 1,
              items: {
                type: "object",
                properties: {
                  targetBot: { type: "string" },
                  prompt: { type: "string" },
                  cwd: { type: "string" },
                  nodeId: { type: "string" },
                  entityKey: { type: "string" },
                  targetSessionId: { type: "string" },
                  workstreamId: { type: "string" },
                  stageTag: { type: "string" },
                  contextMode: { type: "string", enum: ["standard", "minimal"] },
                  projectId: { type: "string" },
                  worktreeMode: { type: "string", enum: ["new_worktree", "existing_worktree", "main_checkout"] },
                  createWorktree: { type: "boolean" },
                  branch: { type: "string" },
                  baseRef: { type: "string" },
                  worktreePath: { type: "string" },
                  useSandbox: { type: "boolean" },
                },
                required: ["targetBot", "prompt"],
              },
            },
            wakePolicy: {
              type: "string",
              enum: ["wait_all_or_error", "wait_all", "immediate"],
              default: "wait_all_or_error",
            },
          },
          required: ["tasks"],
        },
      },
      async (args, ctx) => {
        const callerSess = this.orchestrator.getSession(ctx.sessionId);
        if (!callerSess) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (rawTasks.length === 0) {
          throw new Error("tasks must be a non-empty array");
        }
        const wakePolicy: DelegationWakePolicy = DelegationWakePolicySchema.parse(
          args.wakePolicy ?? "wait_all_or_error",
        );

        // Parse & pre-validate ALL tasks BEFORE creating any remote worktree or child session
        const normalizedTasks: DelegatedTaskInput[] = rawTasks.map((item) => {
          const obj = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          return {
            targetBot: String(obj.targetBot ?? ""),
            prompt: String(obj.prompt ?? ""),
            cwd: typeof obj.cwd === "string" ? obj.cwd : undefined,
            nodeId: typeof obj.nodeId === "string" ? obj.nodeId : undefined,
            entityKey: typeof obj.entityKey === "string" ? obj.entityKey : undefined,
            targetSessionId: typeof obj.targetSessionId === "string" ? obj.targetSessionId : undefined,
            workstreamId: typeof obj.workstreamId === "string" ? obj.workstreamId : undefined,
            stageTag: typeof obj.stageTag === "string" ? obj.stageTag : undefined,
            contextMode:
              obj.contextMode !== undefined
                ? SessionContextModeSchema.parse(obj.contextMode)
                : undefined,
            projectId: typeof obj.projectId === "string" ? obj.projectId : undefined,
            worktreeMode:
              obj.worktreeMode !== undefined
                ? (obj.worktreeMode as DelegatedTaskInput["worktreeMode"])
                : undefined,
            createWorktree: typeof obj.createWorktree === "boolean" ? obj.createWorktree : undefined,
            branch: typeof obj.branch === "string" ? obj.branch : undefined,
            baseRef: typeof obj.baseRef === "string" ? obj.baseRef : undefined,
            worktreeId: typeof obj.worktreeId === "string" ? obj.worktreeId : undefined,
            worktreePath: typeof obj.worktreePath === "string" ? obj.worktreePath : undefined,
            useSandbox: typeof obj.useSandbox === "boolean" ? obj.useSandbox : undefined,
          };
        });

        const batchNewWorktreeKeys = new Set<string>();
        for (const task of normalizedTasks) {
          this.validateDelegatedTask(callerSess, task, batchNewWorktreeKeys);
        }

        // Prepare all child sessions & worktrees; roll back already-created worktrees/sessions on partial failure
        const preparedList: Array<Awaited<ReturnType<HubServer["prepareDelegatedTask"]>>> = [];
        try {
          for (const task of normalizedTasks) {
            const prepared = await this.prepareDelegatedTask(callerSess, task);
            preparedList.push(prepared);
          }
        } catch (err) {
          for (const created of [...preparedList].reverse()) {
            await this.rollbackPreparedTask(created);
          }
          throw err;
        }

        const batch = this.orchestrator.createDelegationBatch({
          parentSessionId: ctx.sessionId,
          workstreamId: callerSess.workstreamId ?? null,
          wakePolicy,
          expectedSessions: preparedList.map((p) => p.childSess.id),
        });

        const tasksOut: Array<Record<string, unknown>> = [];
        try {
          for (const prepared of preparedList) {
            const receipt = await this.submitTurnWithBriefRefreshAsync({
              callerId: `delegate_batch:${batch.id}:${ctx.sessionId}`,
              requestId: `delb_${batch.id}_${randomUUID().slice(0, 8)}`,
              sessionId: prepared.childSess.id,
              userPrompt: prepared.prompt,
              cwd: prepared.cwd,
              permissionLevel: ctx.permissionLevel,
              useSandbox: prepared.useSandbox,
            });
            tasksOut.push({
              toolCategory: "delegate",
              delegatedSessionId: receipt.sessionId,
              batchId: batch.id,
              childSessionId: receipt.sessionId,
              runId: receipt.runId,
              jobId: receipt.jobId,
              targetBotId: prepared.targetBot.id,
              targetBotName: prepared.targetBot.name,
              targetNodeId: prepared.childSess.nodeId,
              delegationDepth: prepared.childSess.delegationDepth,
              workstreamId: prepared.childSess.workstreamId,
              stageTag: prepared.childSess.stageTag,
              contextMode: prepared.childSess.contextMode,
              ...(prepared.childSess.projectId ? { projectId: prepared.childSess.projectId } : {}),
              ...(prepared.childSess.worktreeId ? { worktreeId: prepared.childSess.worktreeId } : {}),
              ...(prepared.childSess.worktreePath ? { worktreePath: prepared.childSess.worktreePath } : {}),
              ...(prepared.childSess.branchName ? { branchName: prepared.childSess.branchName } : {}),
            });
          }
        } catch (err) {
          if (tasksOut.length === 0) {
            this.coreDb.db
              .prepare("UPDATE delegation_batches SET status = 'cancelled', updated_at = ? WHERE id = ?")
              .run(Date.now(), batch.id);
            for (const created of [...preparedList].reverse()) {
              await this.rollbackPreparedTask(created);
            }
          } else {
            let shouldWake = false;
            for (let k = preparedList.length - 1; k >= tasksOut.length; k--) {
              const unsubmitted = preparedList[k]!;
              try {
                const res = this.orchestrator.recordBatchChildCompletion(
                  batch.id,
                  unsubmitted.childSess.id,
                  "failed",
                );
                if (res.shouldWakeParent) shouldWake = true;
              } catch {
                // Ignore secondary bookkeeping error during unwind
              }
              await this.rollbackPreparedTask(unsubmitted);
            }
            if (shouldWake) {
              this.flushQueuedChildReportsIfIdle(ctx.sessionId);
            }
          }
          throw err;
        }

        const delegatedSessionIds = tasksOut
          .map((t) => (typeof t.childSessionId === "string" ? t.childSessionId : ""))
          .filter(Boolean);
        return {
          toolCategory: "delegate" as const,
          batchId: batch.id,
          ...(delegatedSessionIds[0] ? { delegatedSessionId: delegatedSessionIds[0] } : {}),
          delegatedSessionIds,
          wakePolicy: batch.wakePolicy,
          tasks: tasksOut,
        };
      },
    );

    // L1: Send follow-up prompt (or live steer if running) to a session in the same root tree or workstream
    this.tools.registerTool(
      {
        name: "nous_session_send",
        description:
          "Send a follow-up message to an existing session in the same session tree or workstream (steers live if running, otherwise submits a follow-up turn).",
        level: "L1",
        group: "delegation",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
            text: { type: "string" },
            cwd: { type: "string" },
            steerIfRunning: { type: "boolean" },
            useSandbox: { type: "boolean" },
          },
          required: ["sessionId", "text"],
        },
      },
      async (args, ctx) => {
        const targetSessionId = String(args.sessionId ?? "").trim();
        const text = String(args.text ?? "").trim();
        if (!targetSessionId || !text) {
          throw new Error("sessionId and text are required");
        }
        const caller = this.orchestrator.getSession(ctx.sessionId);
        if (!caller) throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        const sess = this.orchestrator.getSession(targetSessionId);
        if (!sess) throw new Error(`Unknown session: ${targetSessionId}`);

        const sameRootTree = caller.rootSessionId === sess.rootSessionId;
        const sameWorkstream =
          Boolean(caller.workstreamId) && caller.workstreamId === sess.workstreamId;
        if (!sameRootTree && !sameWorkstream) {
          throw new Error(
            `FORBIDDEN_SESSION_SCOPE: Target session "${targetSessionId}" is outside the caller's session tree (root=${caller.rootSessionId}) and workstream (${caller.workstreamId ?? "none"}).`,
          );
        }

        const bot = this.orchestrator.getBot(sess.botId);

        const active = this.orchestrator.getActiveRun(targetSessionId);
        if (active && args.steerIfRunning !== false && this.isNodeConnected(active.nodeId)) {
          const steered = await this.callNodeRpc<{ delivered: boolean; mode: string }>(
            active.nodeId,
            "session.steer",
            {
              sessionId: targetSessionId,
              runId: active.runId,
              generation: active.generation,
              text,
            },
            { priority: "control", timeoutMs: 10_000 },
          );
          if (steered.delivered) {
            this.orchestrator.recordSteerEvent({
              sessionId: targetSessionId,
              runId: active.runId,
              generation: active.generation,
              text,
              mode: steered.mode,
            });
            return {
              sessionId: targetSessionId,
              mode: "steered",
              steerMode: steered.mode,
              delivered: steered.delivered,
              runId: active.runId,
            };
          }
        }

        const cwd =
          typeof args.cwd === "string" && args.cwd.trim()
            ? args.cwd.trim()
            : sess.worktreePath?.trim() || bot?.homeDir || this.defaultCwd || process.cwd();
        const useSandbox =
          typeof args.useSandbox === "boolean" ? args.useSandbox : this.defaultUseSandbox;

        const receipt = await this.submitTurnWithBriefRefreshAsync({
          callerId: `session_send:${ctx.sessionId}`,
          requestId: `send_${randomUUID().slice(0, 12)}`,
          sessionId: targetSessionId,
          userPrompt: text,
          cwd,
          permissionLevel: ctx.permissionLevel,
          useSandbox,
        });
        return {
          sessionId: receipt.sessionId,
          mode: "submitted_turn",
          runId: receipt.runId,
          jobId: receipt.jobId,
          ...(receipt.rolledOverFrom ? { rolledOverFrom: receipt.rolledOverFrom } : {}),
          ...(receipt.rolloverReason ? { rolloverReason: receipt.rolloverReason } : {}),
          ...(receipt.continuityBrief
            ? { continuityBrief: redactSecrets(receipt.continuityBrief) }
            : {}),
        };
      },
    );

    // L0: Read-only status/progress/result query for a session, full root tree (rollover-safe), and workstream peers
    this.tools.registerTool(
      {
        name: "nous_session_status",
        description:
          "Read-only status, token usage, and latest summary for a specific sessionId or all sessions in the current root tree (survives Auto-Rollover) and active workstream.",
        level: "L0",
        group: "core",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
          },
        },
      },
      async (args, ctx) => {
        const caller = this.orchestrator.getSession(ctx.sessionId);
        if (!caller) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const summarizeSession = (sessId: string) => {
          const s = this.orchestrator.getSession(sessId);
          if (!s) return null;
          const b = this.orchestrator.getBot(s.botId);
          const evts = this.orchestrator.listSessionEvents(s.id, { tail: 200 });
          const lastFinal = [...evts].reverse().find((e) => e.kind === "assistant_final");
          const lastErr = [...evts].reverse().find((e) => e.kind === "error");
          const lastSummary = lastFinal
            ? String((lastFinal.payload as { finalText?: string }).finalText ?? "").slice(0, 800)
            : lastErr
              ? `ERROR: ${String((lastErr.payload as { message?: string }).message ?? "")}`
              : null;
          return {
            sessionId: s.id,
            title: s.title,
            botId: s.botId,
            botName: b?.name ?? s.botId,
            nodeId: s.nodeId,
            parentSessionId: s.parentSessionId,
            rootSessionId: s.rootSessionId,
            workstreamId: s.workstreamId,
            stageTag: s.stageTag,
            contextMode: s.contextMode,
            projectId: s.projectId,
            worktreePath: s.worktreePath,
            branchName: s.branchName,
            status: s.status,
            turnCount: s.turnCount,
            stepCount: s.stepCount,
            totalInputTokens: s.totalInputTokens,
            totalOutputTokens: s.totalOutputTokens,
            lastSummary,
          };
        };

        if (typeof args.sessionId === "string" && args.sessionId.trim()) {
          const targetId = args.sessionId.trim();
          const target = this.orchestrator.getSession(targetId);
          if (!target) {
            return { found: false };
          }
          // [BE-P0-5] Strictly verify caller belongs to the same root tree OR same non-null workstream
          const sameRootTree = caller.rootSessionId === target.rootSessionId;
          const sameWorkstream =
            Boolean(caller.workstreamId) &&
            Boolean(target.workstreamId) &&
            caller.workstreamId === target.workstreamId;
          if (!sameRootTree && !sameWorkstream) {
            throw new Error(
              `FORBIDDEN_SESSION_SCOPE: Target session "${targetId}" is outside the caller's session tree (root=${caller.rootSessionId}) and workstream (${caller.workstreamId ?? "none"}).`,
            );
          }
          const summary = summarizeSession(target.id);
          return summary ? { found: true, session: summary } : { found: false };
        }
        const rootId = caller.rootSessionId;
        const treeSessions = this.orchestrator
          .listSessionsByRoot(rootId)
          .filter((s) => s.id !== ctx.sessionId);
        const workstreamSessions = caller.workstreamId
          ? this.orchestrator
              .listSessionsByWorkstream(caller.workstreamId)
              .filter((s) => s.id !== ctx.sessionId)
              .map((s) => summarizeSession(s.id))
              .filter(Boolean)
          : undefined;
        return {
          parentSessionId: ctx.sessionId,
          rootSessionId: rootId,
          ...(caller.workstreamId ? { workstreamId: caller.workstreamId } : {}),
          children: treeSessions.map((c) => summarizeSession(c.id)).filter(Boolean),
          ...(workstreamSessions !== undefined ? { workstreamSessions } : {}),
        };
      },
    );

    // L0: List configured Bots and their default Node online status (for multi-bot discovery)
    this.tools.registerTool(
      {
        name: "nous_bot_list",
        description:
          "Read-only list of all configured Bots (id, name, slug, description, defaultProjectId, defaultNodeId, nodeStatus, defaultProvider, defaultModel, defaultEffort, permissionPolicy, acpPermissionPolicy, homeDir, enabledSkills, skillPacks).",
        level: "L0",
        group: "core",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      async (_args, ctx) => {
        const nodesById = new Map(this.orchestrator.listNodes().map((n) => [n.id, n]));
        // [BE-NEW-P1-3] Strict L0 isolation: return ONLY caller's own Bot with minimal redacted fields
        if (ctx.permissionLevel === "L0") {
          const caller = this.orchestrator.getSession(ctx.sessionId);
          const ownBot = caller ? this.orchestrator.getBot(caller.botId) : null;
          if (!ownBot) {
            return { bots: [] };
          }
          return {
            bots: [
              {
                id: ownBot.id,
                name: ownBot.name,
                slug: ownBot.slug,
                status: nodesById.get(ownBot.defaultNodeId)?.status ?? "unknown",
              },
            ],
          };
        }
        const bots = this.orchestrator.listBots().map((b) => {
          let description: string | null = b.description?.trim() || null;
          if (!description) {
            try {
              const soulMd = this.knowledge.readSoul(this.botKnowledgeTarget(b));
              description = extractFirstNonHeadingParagraph(soulMd, 240);
            } catch {
              description = null;
            }
          } else if (description.length > 240) {
            description = `${description.slice(0, 239).trimEnd()}…`;
          }
          return {
            id: b.id,
            name: b.name,
            slug: b.slug,
            description,
            defaultProjectId: b.defaultProjectId ?? null,
            defaultNodeId: b.defaultNodeId,
            nodeStatus: nodesById.get(b.defaultNodeId)?.status ?? "unknown",
            defaultProvider: b.defaultProvider,
            defaultModel: b.defaultModel,
            defaultEffort: b.defaultEffort,
            permissionPolicy: b.permissionPolicy,
            acpPermissionPolicy: b.acpPermissionPolicy ?? null,
            homeDir: b.homeDir,
            enabledSkills: b.enabledSkills,
            skillPacks: b.skillPacks,
            toolGroups: b.toolGroups ?? null,
          };
        });
        return { bots };
      },
    );

    // L0: Inspect current or specified Workstream (brief, docs index, sessions, worktrees)
    this.tools.registerTool(
      {
        name: "nous_workstream_get",
        description:
          "Read-only inspection of a Workstream (defaults to the caller session's workstreamId): returns briefMd, docs index, linked sessions, and cross-node worktrees.",
        level: "L0",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            workstreamId: { type: "string", description: "Optional workstream ID (defaults to current session workstreamId)" },
          },
        },
      },
      async (args, ctx) => {
        const caller = this.orchestrator.getSession(ctx.sessionId);
        const requestedWsId =
          typeof args.workstreamId === "string" && args.workstreamId.trim()
            ? args.workstreamId.trim()
            : undefined;
        // [BE-P0-5] Strict L0 isolation: restrict strictly to caller session's own bound workstream
        if (ctx.permissionLevel === "L0") {
          if (!caller?.workstreamId) {
            throw new Error(
              "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot inspect workstreams.",
            );
          }
          if (requestedWsId && requestedWsId !== caller.workstreamId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: L0 read-only session is restricted to its bound workstream (${caller.workstreamId}) and cannot inspect "${requestedWsId}".`,
            );
          }
        }
        const wsId = requestedWsId ?? caller?.workstreamId ?? "";
        if (!wsId) {
          return { found: false };
        }
        const workstream = this.orchestrator.getWorkstream(wsId);
        if (!workstream) {
          return { found: false };
        }
        return {
          found: true,
          workstream,
          docs: this.orchestrator.listWorkstreamDocs(workstream.id),
          sessions: this.orchestrator
            .listSessionsByWorkstream(workstream.id)
            .map((s) => this.redactSessionContinuityBrief(s)),
          worktrees: this.orchestrator.listWorktrees({ workstreamId: workstream.id }),
        };
      },
    );

    // L0: Read an on-demand Workstream document by slug
    this.tools.registerTool(
      {
        name: "nous_workstream_read_doc",
        description:
          "Read a specific on-demand Markdown document (`slug`) from a Workstream (defaults to caller session's workstreamId).",
        level: "L0",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            slug: { type: "string" },
            workstreamId: { type: "string" },
          },
          required: ["slug"],
        },
      },
      async (args, ctx) => {
        const caller = this.orchestrator.getSession(ctx.sessionId);
        const requestedWsId =
          typeof args.workstreamId === "string" && args.workstreamId.trim()
            ? args.workstreamId.trim()
            : undefined;
        // [BE-P0-5] Strict L0 isolation: restrict strictly to caller session's own bound workstream
        if (ctx.permissionLevel === "L0") {
          if (!caller?.workstreamId) {
            throw new Error(
              "FORBIDDEN_BY_L0_POLICY: Unbound L0 read-only sessions cannot read workstream documents.",
            );
          }
          if (requestedWsId && requestedWsId !== caller.workstreamId) {
            throw new Error(
              `FORBIDDEN_BY_L0_POLICY: L0 read-only session is restricted to its bound workstream (${caller.workstreamId}) and cannot read documents from "${requestedWsId}".`,
            );
          }
        }
        const wsId = requestedWsId ?? caller?.workstreamId ?? "";
        const slug = String(args.slug ?? "").trim();
        if (!wsId || !slug) {
          return { found: false };
        }
        const doc = this.orchestrator.getWorkstreamDoc(wsId, slug);
        return doc ? { found: true, doc } : { found: false };
      },
    );

    // L0: Search active and archived Workstreams via FTS5 (`closureSummary`, `title`, `briefMd`)
    this.tools.registerTool(
      {
        name: "nous_workstream_search",
        description:
          "Two-hop cold retrieval step 1: search active and archived Workstreams by title, briefMd, and closureSummary.",
        level: "L0",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            status: { type: "string", enum: ["active", "archived", "all"] },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
      async (args, ctx) => {
        // [BE-P0-5] Block global workstream search for L0 / non-owner sessions
        if (ctx.permissionLevel === "L0") {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY: Global nous_workstream_search is blocked in L0 read-only sessions.",
          );
        }
        const query = String(args.query ?? "");
        const status = parseWorkstreamStatusFilter(
          typeof args.status === "string" ? args.status : undefined,
        );
        if (!status) {
          throw new Error(`Invalid workstream status filter: ${String(args.status)}`);
        }
        const limit = typeof args.limit === "number" ? args.limit : 20;
        return {
          hits: this.orchestrator.searchWorkstreams(query, { status, limit }),
        };
      },
    );

    // L1: Create a new Workstream (optionally binding caller session + delegation subtree)
    this.tools.registerTool(
      {
        name: "nous_workstream_create",
        description:
          "Create an active Workstream container (zero secrets). Defaults `coordinatorBotId` to caller's Bot and optionally binds the current session (and its delegation subtree) to the new Workstream.",
        level: "L1",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string" },
            briefMd: { type: "string" },
            tags: { type: "array", items: { type: "string" } },
            phase: { type: "string", enum: ["planning", "in_progress", "verifying", "ready_to_archive"] },
            coordinatorBotId: { type: ["string", "null"] },
            bindCurrentSession: { type: "boolean" },
            includeSubtree: { type: "boolean" },
          },
          required: ["title"],
        },
      },
      async (args, ctx) => {
        const caller = this.orchestrator.getSession(ctx.sessionId);
        if (!caller) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        let coordinatorBotId: string | null | undefined;
        if (args.coordinatorBotId === null) {
          coordinatorBotId = null;
        } else if (typeof args.coordinatorBotId === "string" && args.coordinatorBotId.trim()) {
          const trimmed = args.coordinatorBotId.trim();
          const bot = this.orchestrator.getBotByNameOrId(trimmed);
          coordinatorBotId = bot ? bot.id : trimmed;
        } else {
          coordinatorBotId = ctx.botId;
        }

        const parsed = WorkstreamCreateInputSchema.parse({
          title: args.title,
          ...(args.briefMd !== undefined ? { briefMd: args.briefMd } : {}),
          ...(args.tags !== undefined ? { tags: args.tags } : {}),
          ...(args.phase !== undefined ? { phase: args.phase } : {}),
          coordinatorBotId,
        });
        assertNoSecrets(parsed.title);
        if (parsed.briefMd) assertNoSecrets(parsed.briefMd);
        for (const tag of parsed.tags ?? []) {
          assertNoSecrets(tag);
        }

        const bindCurrentSession = args.bindCurrentSession !== false;
        const includeSubtree = args.includeSubtree !== false;
        if (bindCurrentSession && this.isReadOnlyOrNonOwnerSession(caller.id)) {
          throw new Error(
            `FORBIDDEN_L0_REBIND: Session "${caller.id}" is an L0 / non-owner read-only session and cannot be bound to a workstream via MCP.`,
          );
        }

        const workstream = this.orchestrator.createWorkstream(parsed);
        let boundSessionIds: string[] = [];
        if (bindCurrentSession) {
          const bindRes = this.orchestrator.bindSessionToWorkstream(caller.id, workstream.id, {
            includeSubtree,
          });
          boundSessionIds = bindRes.updatedSessionIds;
        }
        this.broadcastWorkstreamUpdate(workstream.id, "created", { boundSessionIds });
        return { workstream, boundSessionIds };
      },
    );

    // L1: Bind a session (and optionally its delegation/rollover subtree) to an active Workstream
    this.tools.registerTool(
      {
        name: "nous_workstream_bind_session",
        description:
          "Bind a session (defaults to caller's session) and optionally its delegation/rollover subtree to an active Workstream. Enforces workstream authorization, subtree isolation, and L0/non-owner protection.",
        level: "L1",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            workstreamId: { type: "string" },
            sessionId: { type: "string" },
            includeSubtree: { type: "boolean" },
          },
          required: ["workstreamId"],
        },
      },
      async (args, ctx) => {
        const caller = this.orchestrator.getSession(ctx.sessionId);
        if (!caller) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const workstreamId =
          typeof args.workstreamId === "string" ? args.workstreamId.trim() : "";
        if (!workstreamId) {
          throw new Error("WORKSTREAM_REQUIRED: workstreamId is required");
        }
        const ws = this.orchestrator.getWorkstream(workstreamId);
        if (!ws) {
          throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${workstreamId}`);
        }
        if (ws.status === "archived") {
          throw new Error(
            `WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is archived; reopen it before binding sessions.`,
          );
        }

        const targetSessionId =
          typeof args.sessionId === "string" && args.sessionId.trim()
            ? args.sessionId.trim()
            : caller.id;
        const target = this.orchestrator.getSession(targetSessionId);
        if (!target) {
          throw new Error(`SESSION_NOT_FOUND: Unknown session ${targetSessionId}`);
        }

        // 1. Target Workstream authorization:
        // Allow ONLY when caller is the coordinator Bot, caller is already bound to `ws`,
        // or `ws.coordinatorBotId === null` AND caller's active session tree is already bound to `ws`.
        const isCoordinator = Boolean(ws.coordinatorBotId && caller.botId === ws.coordinatorBotId);
        const isCallerBound = caller.workstreamId === ws.id;
        const isSameActiveTreeInUnassignedWs =
          ws.coordinatorBotId === null &&
          target.rootSessionId === caller.rootSessionId &&
          this.orchestrator
            .listSessionsByWorkstream(ws.id)
            .some(
              (s) =>
                s.rootSessionId === caller.rootSessionId &&
                !s.archived &&
                s.status !== "closed",
            );
        if (!isCoordinator && !isCallerBound && !isSameActiveTreeInUnassignedWs) {
          throw new Error(
            `FORBIDDEN_WORKSTREAM_ACCESS: Caller session "${caller.id}" is not authorized to bind sessions into workstream "${ws.title}" (${ws.id}).`,
          );
        }

        // 2. Strictly forbid rebinding any L0 / non-owner external channel session into a different workstream
        if (this.isReadOnlyOrNonOwnerSession(target.id) && target.workstreamId !== ws.id) {
          throw new Error(
            `FORBIDDEN_L0_REBIND: Session "${target.id}" is an L0 / non-owner read-only session and cannot be rebound into workstream "${ws.id}" via MCP.`,
          );
        }

        // 3. Session tree containment (cross-tree `isSameBot` is strictly disallowed):
        // Caller may only bind itself or descendants within its own root session tree
        // (or sweep a session already bound to `ws` when caller is the coordinator).
        const isSameTree = target.rootSessionId === caller.rootSessionId;
        const isTargetSelfOrDescendant = this.isSessionSelfOrDescendant(caller.id, target);
        const isCoordSweepingOwnWorkstream = isCoordinator && target.workstreamId === ws.id;
        if ((!isSameTree || !isTargetSelfOrDescendant) && !isCoordSweepingOwnWorkstream) {
          throw new Error(
            `FORBIDDEN_SESSION_ACCESS: Caller session "${caller.id}" cannot bind session "${target.id}" outside its own session subtree.`,
          );
        }

        // 4. Full root-tree `includeSubtree: true` is permitted only when caller is the root session
        // or the workstream coordinator; non-root targets bind only their own descendants.
        const includeSubtree = args.includeSubtree !== false;
        if (
          includeSubtree &&
          target.id === target.rootSessionId &&
          caller.id !== target.rootSessionId &&
          !isCoordinator
        ) {
          throw new Error(
            `FORBIDDEN_SESSION_ACCESS: Only the root session or workstream coordinator can bind the full root session tree "${target.rootSessionId}".`,
          );
        }

        const bindRes = this.orchestrator.bindSessionToWorkstream(target.id, ws.id, {
          includeSubtree,
        });
        this.broadcastWorkstreamUpdate(ws.id, "sessions_bound", {
          updatedSessionIds: bindRes.updatedSessionIds,
        });
        return { workstreamId: ws.id, updatedSessionIds: bindRes.updatedSessionIds };
      },
    );

    // L1: Update a Workstream's shared briefMd (enforces active status, strict single-writer coordinator rule, and secret scanning)
    this.tools.registerTool(
      {
        name: "nous_workstream_update_brief",
        description:
          "Update an active Workstream's shared `briefMd` (<= 8 KiB, zero secrets) or `phase`. Enforces strict single-writer rule when `coordinatorBotId` is configured.",
        level: "L1",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            briefMd: { type: "string" },
            workstreamId: { type: "string" },
            title: { type: "string" },
            phase: { type: "string", enum: ["planning", "in_progress", "verifying", "ready_to_archive"] },
            tags: { type: "array", items: { type: "string" } },
          },
          required: ["briefMd"],
        },
      },
      async (args, ctx) => {
        const { ws } = this.resolveWritableWorkstreamForMcp(
          ctx.sessionId,
          typeof args.workstreamId === "string" ? args.workstreamId : undefined,
        );
        if (typeof args.briefMd !== "string") {
          throw new Error("briefMd must be a string");
        }
        const briefMd = args.briefMd;
        assertNoSecrets(briefMd);
        const title =
          typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined;
        if (title) assertNoSecrets(title);
        const phase =
          args.phase !== undefined ? WorkstreamPhaseSchema.parse(args.phase) : undefined;
        const tags = Array.isArray(args.tags)
          ? args.tags.filter((t): t is string => typeof t === "string")
          : undefined;
        if (tags) {
          for (const tag of tags) assertNoSecrets(tag);
        }

        const updated = this.orchestrator.updateWorkstream(ws.id, {
          briefMd,
          ...(title ? { title } : {}),
          ...(phase ? { phase } : {}),
          ...(tags !== undefined ? { tags } : {}),
        });
        this.broadcastWorkstreamUpdate(ws.id, "brief_updated");
        return { workstream: updated };
      },
    );

    // L1: Upsert an on-demand Workstream document (multi-bot collaborative writes with per-doc author ownership guard)
    this.tools.registerTool(
      {
        name: "nous_workstream_write_doc",
        description:
          "Create or update an on-demand Workstream Markdown document (`slug`, `title`, `contentMd` <= 64 KiB, zero secrets). Any L1+ Bot bound to the active Workstream can author its own docs; existing docs owned by another Bot or Human Owner cannot be overwritten except by their author or the coordinator Bot.",
        level: "L1",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            slug: { type: "string" },
            title: { type: "string" },
            contentMd: { type: "string" },
            workstreamId: { type: "string" },
          },
          required: ["slug", "title", "contentMd"],
        },
      },
      async (args, ctx) => {
        const slug = WorkstreamDocSlugSchema.parse(String(args.slug ?? "").trim());
        const { ws, existingDoc } = this.resolveWorkstreamForDocWriteMcp(
          ctx.sessionId,
          slug,
          typeof args.workstreamId === "string" ? args.workstreamId : undefined,
        );
        const title = String(args.title ?? "").trim();
        if (!title) {
          throw new Error("title must be a non-empty string");
        }
        if (typeof args.contentMd !== "string") {
          throw new Error("contentMd must be a string");
        }
        const contentMd = args.contentMd;
        assertNoSecrets(title);
        assertNoSecrets(contentMd);

        const preservedAuthorBotId = existingDoc ? existingDoc.authorBotId : ctx.botId;
        const doc = this.orchestrator.upsertWorkstreamDoc(ws.id, slug, {
          title,
          contentMd,
          authorBotId: preservedAuthorBotId,
        });
        this.broadcastWorkstreamUpdate(ws.id, "doc_written", {
          slug,
          authorBotId: preservedAuthorBotId,
        });
        return { doc };
      },
    );

    // L1 (escalates to L2 when `forceRunning` is truthy): Archive an active Workstream with closure summary
    this.tools.registerTool(
      {
        name: "nous_workstream_archive",
        description:
          "Archive an active Workstream with an optional `closureSummary` (<= 8 KiB, zero secrets). Rejects if other sessions in the Workstream are still running unless `forceRunning: true` is passed (which requires L2 Owner approval).",
        level: "L1",
        group: "workstream",
        inputSchema: {
          type: "object",
          properties: {
            workstreamId: { type: "string" },
            closureSummary: { type: "string" },
            forceRunning: { type: "boolean" },
          },
        },
      },
      async (args, ctx) => {
        if (args.forceRunning !== undefined && typeof args.forceRunning !== "boolean") {
          throw new Error("INVALID_ARGUMENT: forceRunning must be a boolean");
        }
        const caller = this.orchestrator.getSession(ctx.sessionId);
        if (!caller) {
          throw new Error(`SESSION_NOT_FOUND: ${ctx.sessionId}`);
        }
        const wsId =
          (typeof args.workstreamId === "string" && args.workstreamId.trim()) ||
          caller.workstreamId ||
          "";
        if (!wsId) {
          throw new Error(
            "WORKSTREAM_REQUIRED: No workstreamId provided and current session is not bound to a workstream.",
          );
        }
        const ws = this.orchestrator.getWorkstream(wsId);
        if (!ws) {
          throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${wsId}`);
        }
        if (ws.status === "archived") {
          throw new Error(`WORKSTREAM_ARCHIVED: Workstream "${ws.title}" (${ws.id}) is already archived.`);
        }

        const isCoordinator = Boolean(ws.coordinatorBotId && caller.botId === ws.coordinatorBotId);
        const isBound = caller.workstreamId === ws.id;
        if (ws.coordinatorBotId && !isCoordinator) {
          const coordBot = this.orchestrator.getBot(ws.coordinatorBotId);
          const coordLabel = coordBot ? `${coordBot.name} (${coordBot.id})` : ws.coordinatorBotId;
          throw new Error(
            `WORKSTREAM_COORDINATOR_REQUIRED: Only coordinator Bot ${coordLabel} (or Owner via REST/UI) can archive workstream "${ws.title}".`,
          );
        }
        if (!ws.coordinatorBotId && !isBound) {
          throw new Error(
            `WORKSTREAM_NOT_BOUND: Session "${caller.id}" must be bound to workstream "${ws.id}" to archive it.`,
          );
        }

        let closureSummary: string | undefined;
        if (args.closureSummary !== undefined) {
          if (typeof args.closureSummary !== "string") {
            throw new Error("closureSummary must be a string");
          }
          assertNoSecrets(args.closureSummary);
          closureSummary = args.closureSummary;
        }

        const sessions = this.orchestrator.listSessionsByWorkstream(ws.id);
        const otherRunning = sessions.filter(
          (s) =>
            s.id !== caller.id &&
            (s.status === "running" ||
              s.status === "awaiting_approval" ||
              s.status === "checkpointing"),
        );
        const forceRunning = args.forceRunning === true;
        if (otherRunning.length > 0 && !forceRunning) {
          throw new Error(
            `WORKSTREAM_HAS_RUNNING_SESSIONS: Cannot archive workstream "${ws.title}" while ${otherRunning.length} session(s) are still running (${otherRunning.map((s) => s.id).join(", ")}). Wait for completion or pass forceRunning: true.`,
          );
        }

        const archiveAffectedBatchParents: AffectedBatchParent[] = [];
        if (otherRunning.length > 0 && forceRunning) {
          for (const s of otherRunning) {
            const active = this.orchestrator.getActiveRun(s.id);
            if (active && this.isNodeConnected(active.nodeId)) {
              this.sendNodeNotification(
                active.nodeId,
                "session.cancel",
                {
                  sessionId: s.id,
                  runId: active.runId,
                  newGeneration: active.generation + 1,
                  reason: "workstream_archived",
                },
                "control",
              );
            }
            const cancelRes = this.orchestrator.cancelSessionTree(s.id, "workstream_archived");
            archiveAffectedBatchParents.push(...cancelRes.affectedBatchParents);
          }
        }

        // Preserve worktrees on disk and mark active worktree records as archived
        for (const wt of this.orchestrator.listWorktrees({ workstreamId: ws.id, status: "active" })) {
          this.orchestrator.markWorktreeStatus(wt.id, "archived");
        }

        const archived = this.orchestrator.archiveWorkstream(ws.id, {
          closureSummary,
          closeSessions: true,
        });
        if (!archived) {
          throw new Error(`WORKSTREAM_NOT_FOUND: Unknown workstream ${ws.id}`);
        }
        let takeoversChanged = false;
        for (const archivedSid of archived.archivedSessionIds) {
          this.reclaimSessionBrowserLeases(archivedSid);
          if (this.cleanupSessionTakeoverRuntimeState(archivedSid, { unpauseOnNode: false })) {
            takeoversChanged = true;
          }
        }
        if (takeoversChanged) {
          this.broadcastBrowserTakeoversUpdated("superseded", undefined, {
            reason: "workstream_archived",
            workstreamId: ws.id,
            sessionIds: archived.archivedSessionIds,
          });
        }
        this.wakeAffectedBatchParents(archiveAffectedBatchParents);
        this.broadcastWorkstreamUpdate(ws.id, "archived", {
          archivedSessionIds: archived.archivedSessionIds,
        });
        return {
          workstream: archived.workstream,
          archivedSessionIds: archived.archivedSessionIds,
        };
      },
      (args) => ({
        summary: `Force-archive workstream ${String(args.workstreamId ?? "(current)")} and cancel active sessions`,
        commandPreview: `nous_workstream_archive(workstreamId=${String(args.workstreamId ?? "current")}, forceRunning=${String(args.forceRunning)})`,
        matchedRule: "hub_tool:nous_workstream_archive:force_running",
        matchedSnippet: `forceRunning=${String(args.forceRunning)} workstreamId=${String(args.workstreamId ?? "current")}`,
      }),
      {
        resolveLevel: (args) => (Boolean(args.forceRunning) ? "L2" : "L1"),
      },
    );

    // L0: List Git worktrees for a repository on the target (or session's) Node
    this.tools.registerTool(
      {
        name: "nous_worktree_list",
        description: "List managed Git worktrees for a repository on a Node (defaults to the caller session's Node).",
        level: "L0",
        group: "git",
        inputSchema: {
          type: "object",
          properties: {
            repoPath: { type: "string", description: "Absolute path to the Git repository on the target Node" },
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
          },
          required: ["repoPath"],
        },
      },
      async (args, ctx) => {
        if (ctx.permissionLevel === "L0") {
          throw new Error(
            "FORBIDDEN_BY_L0_POLICY (L0_SCOPE_RESTRICTED): nous_worktree_list is blocked in L0 read-only sessions.",
          );
        }
        const sess = this.orchestrator.getSession(ctx.sessionId);
        const targetNodeId =
          typeof args.nodeId === "string" && args.nodeId.trim()
            ? args.nodeId.trim()
            : sess?.nodeId;
        if (!targetNodeId) {
          throw new Error("Unable to determine target nodeId for nous_worktree_list");
        }
        const params = WorktreeListParamsSchema.parse({ repoPath: String(args.repoPath ?? "") });
        return this.callNodeRpc(targetNodeId, "worktree.list", params, {
          priority: "normal",
          timeoutMs: 15_000,
        });
      },
    );

    // L1: Create a managed Git worktree on the target (or session's) Node and sync SQLite worktrees ledger
    this.tools.registerTool(
      {
        name: "nous_worktree_create",
        description:
          "Create an isolated Git worktree (with optional CoW/sparse paths) on a Node (defaults to the caller session's Node) and record it in Hub's SQLite worktrees ledger.",
        level: "L1",
        group: "git",
        inputSchema: {
          type: "object",
          properties: {
            repoPath: { type: "string" },
            worktreePath: { type: "string" },
            branch: { type: "string" },
            baseRef: { type: "string" },
            sparsePaths: { type: "array", items: { type: "string" } },
            includePaths: { type: "array", items: { type: "string" } },
            nodeId: { type: "string" },
          },
          required: ["repoPath", "worktreePath", "branch"],
        },
      },
      async (args, ctx) => {
        const sess = this.orchestrator.getSession(ctx.sessionId);
        const targetNodeId =
          typeof args.nodeId === "string" && args.nodeId.trim()
            ? args.nodeId.trim()
            : sess?.nodeId;
        if (!targetNodeId) {
          throw new Error("Unable to determine target nodeId for nous_worktree_create");
        }
        const params = WorktreeCreateParamsSchema.parse({
          repoPath: args.repoPath,
          worktreePath: args.worktreePath,
          branch: args.branch,
          ...(typeof args.baseRef === "string" && args.baseRef.trim()
            ? { baseRef: args.baseRef.trim() }
            : {}),
          ...(Array.isArray(args.sparsePaths) ? { sparsePaths: args.sparsePaths } : {}),
          ...(Array.isArray(args.includePaths) ? { includePaths: args.includePaths } : {}),
        });
        assertValidGitRefArg(params.branch, "branch");
        if (params.baseRef) {
          assertValidGitRefArg(params.baseRef, "baseRef");
        }
        const created = await this.callNodeRpc<Record<string, unknown>>(
          targetNodeId,
          "worktree.create",
          params,
          {
            priority: "normal",
            timeoutMs: 30_000,
          },
        );

        const targetNode = this.orchestrator.getNode(targetNodeId);
        const nodePlatform = targetNode?.platform ?? "linux";
        const normRepo = normalizeRemotePath(nodePlatform, params.repoPath);
        const matchedProject =
          this.orchestrator
            .listProjects()
            .find(
              (p) =>
                p.nodeId === targetNodeId &&
                normalizeRemotePath(nodePlatform, p.repoPath) === normRepo,
            ) ?? null;
        const cowRaw = created?.cowStrategy;
        const cowStrategy: CowStrategy =
          cowRaw === "apfs" || cowRaw === "reflink" ? cowRaw : "none";
        const record = this.orchestrator.recordWorktree({
          nodeId: targetNodeId,
          projectId: matchedProject?.id ?? sess?.projectId ?? null,
          workstreamId: sess?.workstreamId ?? null,
          repoPath: params.repoPath,
          worktreePath:
            typeof created?.worktreePath === "string" && created.worktreePath.trim()
              ? created.worktreePath
              : params.worktreePath,
          branch:
            typeof created?.branch === "string" && created.branch.trim()
              ? created.branch
              : params.branch,
          baseRef: params.baseRef ?? matchedProject?.defaultBranch ?? "",
          cowStrategy,
          status: "active",
        });

        return {
          ...(created && typeof created === "object" ? created : {}),
          worktreeId: record.id,
          worktreeRecord: record,
        };
      },
    );

    // L1 (escalates to L2 approval when force=true): Remove a managed Git worktree and sync SQLite worktrees ledger
    this.tools.registerTool(
      {
        name: "nous_worktree_remove",
        description:
          "Remove a managed Git worktree on a Node (defaults to the caller session's Node) and mark it cleaned in Hub's SQLite worktrees ledger. Setting `force: true` escalates to L2 owner approval.",
        level: "L1",
        group: "git",
        inputSchema: {
          type: "object",
          properties: {
            repoPath: { type: "string" },
            worktreePath: { type: "string" },
            force: { type: "boolean" },
            nodeId: { type: "string" },
          },
          required: ["repoPath", "worktreePath"],
        },
      },
      async (args, ctx) => {
        if (args.force !== undefined && typeof args.force !== "boolean") {
          throw new Error("INVALID_ARGUMENT: `force` must be a boolean");
        }
        const sess = this.orchestrator.getSession(ctx.sessionId);
        const targetNodeId =
          typeof args.nodeId === "string" && args.nodeId.trim()
            ? args.nodeId.trim()
            : sess?.nodeId;
        if (!targetNodeId) {
          throw new Error("Unable to determine target nodeId for nous_worktree_remove");
        }
        const params = WorktreeRemoveParamsSchema.parse({
          repoPath: args.repoPath,
          worktreePath: args.worktreePath,
          force: args.force === true,
        });
        const removed = await this.callNodeRpc<Record<string, unknown>>(
          targetNodeId,
          "worktree.remove",
          params,
          {
            priority: "normal",
            timeoutMs: 30_000,
          },
        );

        const targetNode = this.orchestrator.getNode(targetNodeId);
        const nodePlatform = targetNode?.platform ?? "linux";
        const normWtPath = normalizeRemotePath(nodePlatform, params.worktreePath);
        const normCmp = nodePlatform === "win32" ? normWtPath.toLowerCase() : normWtPath;
        const cleanedLedgerIds: string[] = [];
        for (const wt of this.orchestrator.listWorktrees({ nodeId: targetNodeId, status: "all" })) {
          if (wt.status === "cleaned") continue;
          const wtNorm = normalizeRemotePath(nodePlatform, wt.worktreePath);
          const wtCmp = nodePlatform === "win32" ? wtNorm.toLowerCase() : wtNorm;
          if (wtCmp === normCmp) {
            this.orchestrator.markWorktreeStatus(wt.id, "cleaned");
            cleanedLedgerIds.push(wt.id);
          }
        }

        return {
          ...(removed && typeof removed === "object" ? removed : { removed: true }),
          cleanedLedgerIds,
        };
      },
      (args) => ({
        summary: `Force-remove Git worktree "${String(args.worktreePath ?? "")}" (discards uncommitted changes)`,
        commandPreview: `git worktree remove --force ${String(args.worktreePath ?? "")}`,
      }),
      {
        resolveLevel: (args) => (Boolean(args.force) ? "L2" : "L1"),
      },
    );

    // L1: Propose a new skill/invariant draft (never writes to Knowledge repo without owner approval!)
    this.tools.registerTool(
      {
        name: "nous_knowledge_propose_draft",
        description: "Propose a skill_draft, invariant, or bot_blueprint draft for owner review and Git commit.",
        level: "L1",
        group: "core",
        inputSchema: {
          type: "object",
          properties: {
            kind: { type: "string", enum: ["skill", "invariant", "bot_blueprint"] },
            title: { type: "string" },
            contentMd: { type: "string" },
          },
          required: ["kind", "title", "contentMd"],
        },
      },
      async (args, ctx) => {
        const contentMd = String(args.contentMd ?? "");
        assertNoSecrets(contentMd);
        const draft = this.orchestrator.createSkillDraft({
          kind: (args.kind as SkillDraft["kind"]) ?? "skill",
          sourceSession: ctx.sessionId,
          title: String(args.title ?? "untitled"),
          contentMd,
        });
        this.pushDraftCardToBoundChannels(ctx.sessionId, draft);
        return { draftId: draft.id, status: draft.status };
      },
    );

    // L2: Credential-isolated IM outbound send (credentials never enter Agent child process!)
    this.tools.registerTool(
      {
        name: "nous_channel_send",
        description:
          "Send an outbound message to a registered IM channel using Hub-isolated credentials. Always requires Owner L2 approval.",
        level: "L2",
        group: "channel",
        inputSchema: {
          type: "object",
          properties: {
            channelId: { type: "string" },
            conversationKey: { type: "string" },
            threadKey: { type: "string" },
            markdown: { type: "string" },
            isExternalGroup: { type: "boolean" },
          },
          required: ["channelId", "conversationKey", "markdown"],
        },
      },
      async (args) => {
        const channelId = String(args.channelId ?? "");
        const response = OutboundResponseSchema.parse({
          conversationKey: String(args.conversationKey ?? ""),
          threadKey: typeof args.threadKey === "string" ? args.threadKey : undefined,
          markdown: String(args.markdown ?? ""),
        });
        const sent = await this.channels.send(channelId, response);
        const adapter = this.channels.getAdapter(channelId);
        return {
          channelId,
          externalMessageIds: sent.map((s) => s.externalMessageId),
          recallSupported: Boolean(adapter?.capabilities.recall),
          recallWindowEndsAt: Date.now() + 120_000,
        };
      },
      (args) => ({
        summary: `${args.isExternalGroup ? "[EXTERNAL GROUP DOUBLE-CONFIRM] " : ""}Send outbound message via channel "${String(args.channelId)}" to "${String(args.conversationKey)}"`,
        commandPreview: String(args.markdown ?? "").slice(0, 300),
      }),
    );

    // ---------- Part B4: Native Web CUA Browser MCP Tools (PR-1: 5 L1 tools, upload escalates to L2) ----------

    const resolveBrowserNodeId = (args: Record<string, unknown>, sessionId: string): string => {
      const sess = this.orchestrator.getSession(sessionId);
      const explicit =
        typeof args.nodeId === "string" && args.nodeId.trim().length > 0 ? args.nodeId.trim() : "";
      const targetNodeId = explicit || sess?.nodeId || "";
      if (!targetNodeId) {
        throw new Error("NODE_REQUIRED: Unable to determine target nodeId for browser tool");
      }
      return targetNodeId;
    };

    // 1. L1: Open URL in a managed browser tab lease (reuses matching lease or acquires up to MAX_LEASES_PER_SESSION)
    this.tools.registerTool(
      {
        name: "nous_browser_open",
        description:
          "Open a URL in a session-scoped browser tab lease on a Node (defaults to caller session's Node), reusing an identical (nodeId, profileId, allowedDomains, ephemeral) lease when present, and return an interactive accessibility snapshot (`snapshot -i`).",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            profileId: { type: "string", description: "Persistent browser profile ID (e.g. 'work-sso', 'default')" },
            url: { type: "string", description: "Target http(s) URL to open" },
            allowedDomains: {
              type: "array",
              items: { type: "string" },
              description: "Optional domain allowlist enforced for this browser lease",
            },
            ephemeral: {
              type: "boolean",
              description: "When true, use an isolated non-persistent session with strict native domain containment",
            },
          },
          required: ["profileId", "url"],
        },
      },
      async (args, ctx) => {
        const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
        if (!profileId) {
          throw new Error("INVALID_ARGUMENT: `profileId` must be a non-empty string");
        }
        const rawUrl = typeof args.url === "string" ? args.url.trim() : "";
        if (!rawUrl) {
          throw new Error("INVALID_ARGUMENT: `url` must be a non-empty URL string");
        }
        if (
          args.allowedDomains !== undefined &&
          (!Array.isArray(args.allowedDomains) ||
            args.allowedDomains.some((d) => typeof d !== "string"))
        ) {
          throw new Error("INVALID_ARGUMENT: `allowedDomains` must be an array of strings");
        }
        if (args.ephemeral !== undefined && typeof args.ephemeral !== "boolean") {
          throw new Error("INVALID_ARGUMENT: `ephemeral` must be a boolean");
        }
        const allowedDomains = normalizeBrowserAllowedDomains(
          args.allowedDomains as string[] | undefined,
        );
        const ephemeral = args.ephemeral === true;
        const leaseReq = BrowserLeaseRequestSchema.parse({
          profileId,
          sessionId: ctx.sessionId,
          initialUrl: rawUrl,
          allowedDomains,
          ...(ephemeral ? { ephemeral: true } : {}),
        });
        const targetNodeId = resolveBrowserNodeId(args, ctx.sessionId);

        let activeLease = this.browserLeases.findReusable({
          sessionId: ctx.sessionId,
          nodeId: targetNodeId,
          profileId: leaseReq.profileId,
          allowedDomains,
          ephemeral,
        });

        if (activeLease) {
          const pausedEntry = this.pausedLeases.get(activeLease.leaseId);
          if (pausedEntry) {
            return {
              paused: true,
              takeoverId: pausedEntry.takeoverId,
              leaseId: activeLease.leaseId,
              nodeId: activeLease.nodeId,
              profileId: activeLease.profileId,
              mode: "async_handoff",
              instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
            };
          }
        }
        if (!ephemeral && this.getActiveInteractiveProfileLock(targetNodeId, leaseReq.profileId)) {
          throw new Error(
            `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${leaseReq.profileId}" on node "${targetNodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
          );
        }

        let reused = false;

        if (activeLease) {
          try {
            const openParams = BrowserActionParamsSchema.parse({
              leaseId: activeLease.leaseId,
              action: "open",
              target: rawUrl,
              observe: false,
            });
            await this.callNodeRpc(targetNodeId, "browser.action", openParams, { timeoutMs: 45_000 });
            this.browserLeases.touch(activeLease.leaseId, { url: rawUrl });
            reused = true;
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            if (STALE_BROWSER_LEASE_RE.test(msg)) {
              this.browserLeases.delete(activeLease.leaseId);
              this.pausedLeases.delete(activeLease.leaseId);
              activeLease = undefined;
            } else {
              throw err;
            }
          }
        }

        if (!activeLease) {
          if (this.browserLeases.countBySession(ctx.sessionId) >= MAX_LEASES_PER_SESSION) {
            throw new Error(
              `BROWSER_LEASE_LIMIT_EXCEEDED: Session "${ctx.sessionId}" already holds ${MAX_LEASES_PER_SESSION} active browser leases (max ${MAX_LEASES_PER_SESSION}). Close an unused lease with nous_browser_close first.`,
            );
          }
          const acquiredRaw = await this.callNodeRpc<unknown>(
            targetNodeId,
            "browser.acquire",
            leaseReq,
            { timeoutMs: 45_000 },
          );
          const acquired = unwrapAcquiredBrowserLease(acquiredRaw);
          if (!acquired) {
            throw new Error("BROWSER_ACQUIRE_INVALID_RESPONSE: Node returned browser.acquire response without leaseId");
          }
          activeLease = this.browserLeases.register({
            leaseId: acquired.leaseId,
            nodeId: targetNodeId,
            profileId: acquired.profileId ?? leaseReq.profileId,
            sessionId: ctx.sessionId,
            allowedDomains,
            ephemeral,
            lastUsedAt: Date.now(),
            source: "mcp",
            tabIndex: acquired.tabIndex,
            targetId: acquired.targetId,
            url: acquired.url ?? rawUrl,
          });
        }

        const snapParams = BrowserActionParamsSchema.parse({
          leaseId: activeLease.leaseId,
          action: "snapshot",
          delta: false,
        });
        const snapRaw = await this.callNodeRpc<{ output?: string }>(
          targetNodeId,
          "browser.action",
          snapParams,
          { timeoutMs: 45_000 },
        );
        this.browserLeases.touch(activeLease.leaseId);

        return {
          leaseId: activeLease.leaseId,
          nodeId: targetNodeId,
          profileId: activeLease.profileId,
          url: activeLease.url ?? rawUrl,
          reused,
          snapshot: typeof snapRaw?.output === "string" ? redactSecrets(snapRaw.output) : "",
        };
      },
    );

    // 2. L1 (escalates to L2 on action === "upload"): Execute structured browser action on owned lease
    this.tools.registerTool(
      {
        name: "nous_browser_act",
        description:
          "Execute a structured browser action on a session-owned browser lease (defaults to the caller session's most recently used active lease). Local file upload (`action: 'upload'`) escalates to Owner L2 approval.",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            leaseId: { type: "string", description: "Optional lease ID (defaults to session's most recent active lease)" },
            action: { type: "string", enum: [...BrowserActionNameSchema.options] },
            target: { type: "string" },
            value: { type: "string" },
            observe: { type: "boolean" },
            delta: { type: "boolean" },
            selector: { type: "string" },
            direction: { type: "string", enum: ["up", "down", "left", "right"] },
            amount: { type: "integer", minimum: 1, maximum: 20_000 },
            by: { type: "string", enum: ["value", "label"] },
            files: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
            waitMode: { type: "string", enum: ["selector", "text", "url", "load"] },
            waitState: { type: "string", enum: ["visible", "hidden", "attached", "detached"] },
            loadState: { type: "string", enum: ["domcontentloaded", "load", "networkidle"] },
            timeoutMs: { type: "integer", minimum: 1, maximum: 30_000 },
            dialogAction: { type: "string", enum: ["status", "accept", "dismiss"] },
            filter: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 50 },
            clear: { type: "boolean" },
            fullPage: { type: "boolean" },
            annotate: { type: "boolean" },
          },
          required: ["action"],
        },
      },
      async (args, ctx) => {
        const explicitLeaseId =
          typeof args.leaseId === "string" && args.leaseId.trim().length > 0
            ? args.leaseId.trim()
            : undefined;
        const lease = this.browserLeases.resolveForSession(ctx.sessionId, explicitLeaseId);

        const pausedEntry = this.pausedLeases.get(lease.leaseId);
        if (pausedEntry) {
          return {
            paused: true,
            takeoverId: pausedEntry.takeoverId,
            leaseId: lease.leaseId,
            nodeId: lease.nodeId,
            profileId: lease.profileId,
            mode: "async_handoff",
            instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
          };
        }
        if (!lease.ephemeral && this.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)) {
          throw new Error(
            `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
          );
        }

        const candidate: Record<string, unknown> = {
          leaseId: lease.leaseId,
          action: args.action,
        };
        const optionalFields: Array<keyof BrowserActionParams> = [
          "target",
          "value",
          "observe",
          "delta",
          "selector",
          "direction",
          "amount",
          "by",
          "files",
          "waitMode",
          "waitState",
          "loadState",
          "timeoutMs",
          "dialogAction",
          "filter",
          "limit",
          "clear",
          "fullPage",
          "annotate",
        ];
        for (const field of optionalFields) {
          if (args[field] !== undefined) {
            candidate[field] = args[field];
          }
        }
        if (candidate.action === "open" && candidate.target === undefined && typeof candidate.value === "string") {
          candidate.target = candidate.value;
        }
        const params = BrowserActionParamsSchema.parse(candidate);
        if (params.action === "upload" && (!params.files || params.files.length === 0)) {
          throw new Error("INVALID_ARGUMENT: `nous_browser_act` with action 'upload' requires non-empty `files`");
        }

        const rawRes = await this.callNodeRpc<Record<string, unknown>>(
          lease.nodeId,
          "browser.action",
          params,
          { timeoutMs: 45_000 },
        );
        const navigatedUrl =
          params.action === "open"
            ? (typeof params.target === "string" ? params.target : typeof params.value === "string" ? params.value : undefined)
            : undefined;
        this.browserLeases.touch(
          lease.leaseId,
          navigatedUrl !== undefined ? { url: navigatedUrl } : undefined,
        );
        return this.materializeBrowserActionResult(rawRes, { sessionId: ctx.sessionId });
      },
      (args) => {
        const filesList = Array.isArray(args.files)
          ? args.files.map((f) => String(f)).filter(Boolean)
          : [];
        const previewFiles =
          filesList.length > 0
            ? filesList.slice(0, 5).join(", ") +
              (filesList.length > 5 ? ` (+${filesList.length - 5} more)` : "")
            : "(unspecified)";
        return {
          summary: `Upload local file(s) to browser: ${previewFiles}`,
          commandPreview: `nous_browser_act(action=upload, target=${String(args.target ?? "")}, files=[${previewFiles}])`,
          matchedRule: "hub_tool:nous_browser_act:upload",
          matchedSnippet: previewFiles,
        };
      },
      {
        resolveLevel: (args) => {
          const action = typeof args.action === "string" ? args.action.trim() : "";
          if (action === "upload") {
            const filesList = Array.isArray(args.files)
              ? args.files.map((f) => String(f)).filter(Boolean)
              : [];
            const previewFiles =
              filesList.length > 0
                ? filesList.slice(0, 5).join(", ") +
                  (filesList.length > 5 ? ` (+${filesList.length - 5} more)` : "")
                : "(unspecified)";
            return {
              level: "L2",
              approvalScopeKey: "upload",
              summary: `Upload local file(s) to browser: ${previewFiles}`,
            };
          }
          return "L1";
        },
      },
    );

    // 3. L1: Inspect current page state (snapshot, screenshot -> ArtifactRef, errors, console, network, url)
    this.tools.registerTool(
      {
        name: "nous_browser_inspect",
        description:
          "Inspect an owned browser lease: 'snapshot', 'screenshot' (stored in ArtifactStore returning compact ArtifactRef, never raw base64), 'errors', 'console', 'network' (redacted summaries), or 'url'.",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            leaseId: { type: "string", description: "Optional lease ID (defaults to session's most recent active lease)" },
            kind: {
              type: "string",
              enum: ["snapshot", "screenshot", "errors", "console", "network", "url"],
            },
            delta: { type: "boolean" },
            selector: { type: "string" },
            filter: { type: "string" },
            limit: { type: "integer", minimum: 1, maximum: 50 },
            clear: { type: "boolean" },
            fullPage: { type: "boolean" },
            annotate: { type: "boolean" },
          },
          required: ["kind"],
        },
      },
      async (args, ctx) => {
        const kind = typeof args.kind === "string" ? args.kind.trim() : "";
        const validKinds = new Set(["snapshot", "screenshot", "errors", "console", "network", "url"]);
        if (!validKinds.has(kind)) {
          throw new Error(
            `INVALID_ARGUMENT: \`kind\` must be one of snapshot, screenshot, errors, console, network, url (got "${kind}")`,
          );
        }
        const explicitLeaseId =
          typeof args.leaseId === "string" && args.leaseId.trim().length > 0
            ? args.leaseId.trim()
            : undefined;
        const lease = this.browserLeases.resolveForSession(ctx.sessionId, explicitLeaseId);

        const pausedEntry = this.pausedLeases.get(lease.leaseId);
        if (pausedEntry) {
          return {
            paused: true,
            takeoverId: pausedEntry.takeoverId,
            leaseId: lease.leaseId,
            nodeId: lease.nodeId,
            profileId: lease.profileId,
            mode: "async_handoff",
            instruction: BROWSER_TAKEOVER_PAUSED_INSTRUCTION,
          };
        }
        if (!lease.ephemeral && this.getActiveInteractiveProfileLock(lease.nodeId, lease.profileId)) {
          throw new Error(
            `PROFILE_IN_HUMAN_TAKEOVER: Browser profile "${lease.profileId}" on node "${lease.nodeId}" is currently locked for interactive human takeover. Retry after human takeover finishes.`,
          );
        }

        const mappedAction: BrowserActionParams["action"] =
          kind === "url" ? "get_url" : (kind as BrowserActionParams["action"]);
        const params = BrowserActionParamsSchema.parse({
          leaseId: lease.leaseId,
          action: mappedAction,
          ...(args.delta !== undefined ? { delta: args.delta } : {}),
          ...(args.selector !== undefined ? { selector: args.selector } : {}),
          ...(args.filter !== undefined ? { filter: args.filter } : {}),
          ...(args.limit !== undefined ? { limit: args.limit } : {}),
          ...(args.clear !== undefined ? { clear: args.clear } : {}),
          ...(args.fullPage !== undefined ? { fullPage: args.fullPage } : {}),
          ...(args.annotate !== undefined ? { annotate: args.annotate } : {}),
        });

        const rawRes = await this.callNodeRpc<Record<string, unknown>>(
          lease.nodeId,
          "browser.action",
          params,
          { timeoutMs: 45_000 },
        );
        this.browserLeases.touch(lease.leaseId);

        const materialized = this.materializeBrowserActionResult(rawRes, { sessionId: ctx.sessionId });
        if (kind === "screenshot" && materialized.artifact && typeof materialized.artifact === "object") {
          const artifactRef = materialized.artifact as ArtifactRef;
          return {
            leaseId: lease.leaseId,
            nodeId: lease.nodeId,
            profileId: lease.profileId,
            kind: "screenshot",
            ...artifactRef,
            artifact: artifactRef,
            screenshot: artifactRef,
            ...(materialized.annotations !== undefined ? { annotations: materialized.annotations } : {}),
          };
        }
        return {
          leaseId: lease.leaseId,
          nodeId: lease.nodeId,
          profileId: lease.profileId,
          kind,
          ...materialized,
        };
      },
    );

    // 4. L1: Probe SSO login health for a browser profile
    this.tools.registerTool(
      {
        name: "nous_browser_sso_probe",
        description:
          "Probe whether a persistent browser profile's SSO session is healthy or expired on a Node (defaults to caller session's Node).",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            profileId: { type: "string" },
            checkUrl: { type: "string" },
            loginUrlPattern: { type: "string" },
            expectedSelector: { type: "string" },
            leaseId: { type: "string", description: "Optional session-owned active leaseId to probe in-place" },
          },
          required: ["profileId", "checkUrl"],
        },
      },
      async (args, ctx) => {
        const explicitLeaseId =
          typeof args.leaseId === "string" && args.leaseId.trim().length > 0
            ? args.leaseId.trim()
            : undefined;
        let targetNodeId: string;
        if (explicitLeaseId) {
          const ownedLease = this.browserLeases.resolveForSession(ctx.sessionId, explicitLeaseId);
          targetNodeId = ownedLease.nodeId;
        } else {
          targetNodeId = resolveBrowserNodeId(args, ctx.sessionId);
        }
        const params = BrowserSsoProbeParamsSchema.parse({
          profileId: args.profileId,
          checkUrl: args.checkUrl,
          ...(args.loginUrlPattern !== undefined ? { loginUrlPattern: args.loginUrlPattern } : {}),
          ...(args.expectedSelector !== undefined ? { expectedSelector: args.expectedSelector } : {}),
          ...(explicitLeaseId ? { leaseId: explicitLeaseId } : {}),
        });
        const res = await this.callNodeRpc(targetNodeId, "browser.sso_probe", params, {
          timeoutMs: 45_000,
        });
        this.persistSsoProbeMeta(targetNodeId, params.profileId, res, {
          checkUrl: params.checkUrl,
          loginUrlPattern: params.loginUrlPattern,
        });
        return res;
      },
    );

    // 5. L1: Close/release one or all owned browser leases for the current session
    this.tools.registerTool(
      {
        name: "nous_browser_close",
        description:
          "Release one session-owned browser tab lease (by leaseId or most recent active lease) or all leases owned by the current session (`closeAll: true`).",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            leaseId: { type: "string" },
            closeAll: { type: "boolean" },
          },
        },
      },
      async (args, ctx) => {
        if (args.closeAll !== undefined && typeof args.closeAll !== "boolean") {
          throw new Error("INVALID_ARGUMENT: `closeAll` must be a boolean");
        }
        if (args.closeAll === true) {
          const owned = this.browserLeases.deleteBySession(ctx.sessionId);
          const releasedLeaseIds: string[] = [];
          for (const lease of owned) {
            this.pausedLeases.delete(lease.leaseId);
            if (this.isNodeConnected(lease.nodeId)) {
              await this.callNodeRpc(
                lease.nodeId,
                "browser.release",
                { leaseId: lease.leaseId },
                { priority: "control", timeoutMs: 15_000 },
              ).catch(() => undefined);
            }
            releasedLeaseIds.push(lease.leaseId);
          }
          return {
            ok: true,
            releasedLeaseIds,
            count: releasedLeaseIds.length,
          };
        }

        const explicitLeaseId =
          typeof args.leaseId === "string" && args.leaseId.trim().length > 0
            ? args.leaseId.trim()
            : undefined;
        const lease = this.browserLeases.resolveForSession(ctx.sessionId, explicitLeaseId);
        this.browserLeases.delete(lease.leaseId);
        this.pausedLeases.delete(lease.leaseId);
        const res = await this.callNodeRpc<Record<string, unknown>>(
          lease.nodeId,
          "browser.release",
          { leaseId: lease.leaseId },
          { priority: "control", timeoutMs: 15_000 },
        );
        return {
          ok: true,
          leaseId: lease.leaseId,
          releasedLeaseIds: [lease.leaseId],
          ...(res && typeof res === "object" ? res : {}),
        };
      },
    );

    // 6. L1: Durable async human browser takeover handoff (NEVER blocks; pauses lease & notifies Cockpit/Needs You/IM)
    this.tools.registerTool(
      {
        name: "nous_browser_request_takeover",
        description:
          "Request durable async human takeover of a browser profile/tab (e.g. for SSO login, QR scan, 2FA, or CAPTCHA). Returns immediately with an async_handoff receipt; stop browser calls and end your turn so Hub pauses the session and resumes automatically once the human hands back control.",
        level: "L1",
        group: "browser",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to lease or session Node)" },
            profileId: { type: "string", description: "Persistent browser profile ID (e.g. 'work-sso')" },
            leaseId: { type: "string", description: "Optional session-owned browser lease ID to pause" },
            reason: { type: "string", description: "Clear explanation of why human takeover is required" },
            hintUrl: { type: "string", description: "Optional current page URL for context" },
            checkUrl: { type: "string", description: "Optional URL used to verify SSO login health after takeover" },
            loginUrlPattern: { type: "string", description: "Optional URL substring/pattern indicating unauthenticated login page" },
          },
          required: ["profileId", "reason"],
        },
      },
      async (args, ctx) => {
        const parsed = BrowserTakeoverRequestInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
          );
        }
        const input = parsed.data;
        const sess = this.orchestrator.getSession(ctx.sessionId);
        if (!sess) {
          throw new Error(`SESSION_NOT_FOUND: Unknown session "${ctx.sessionId}"`);
        }

        let targetNodeId: string;
        let lease: TrackedBrowserLease | undefined;
        if (input.leaseId) {
          lease = this.browserLeases.resolveForSession(ctx.sessionId, input.leaseId);
          targetNodeId = lease.nodeId;
        } else {
          targetNodeId = resolveBrowserNodeId(args, ctx.sessionId);
          lease = this.browserLeases
            .listBySession(ctx.sessionId)
            .find((l) => l.nodeId === targetNodeId && l.profileId === input.profileId);
        }

        // Best-effort redacted JPEG thumbnail before pausing (non-fatal if no lease or capture fails)
        let screenshotArtifactId: string | undefined;
        if (lease && this.isNodeConnected(targetNodeId)) {
          try {
            const shotRes = await this.callNodeRpc<Record<string, unknown>>(
              targetNodeId,
              "browser.action",
              BrowserActionParamsSchema.parse({
                leaseId: lease.leaseId,
                action: "screenshot",
                observe: false,
              }),
              { timeoutMs: 10_000 },
            );
            const shotRaw = shotRes?.screenshot;
            if (
              shotRaw &&
              typeof shotRaw === "object" &&
              !Array.isArray(shotRaw) &&
              typeof (shotRaw as { base64?: unknown }).base64 === "string" &&
              (shotRaw as { base64: string }).base64.length > 0
            ) {
              const shot = shotRaw as { base64: string; mimeType?: unknown };
              const mimeType =
                typeof shot.mimeType === "string" && shot.mimeType.trim().length > 0
                  ? shot.mimeType.trim()
                  : "image/jpeg";
              const stored = this.artifacts.put({
                data: Buffer.from(shot.base64, "base64"),
                mimeType,
                sessionId: ctx.sessionId,
                ttlMs: BROWSER_SCREENSHOT_ARTIFACT_TTL_MS,
              });
              screenshotArtifactId = stored.id;
            }
          } catch {
            // Non-fatal thumbnail capture
          }
        }

        const rawHintUrl = input.hintUrl ?? lease?.url;
        const redactedHintUrl = rawHintUrl
          ? (sanitizeTakeoverUrl(rawHintUrl) ?? redactSecrets(rawHintUrl))
          : undefined;
        const safeCheckUrl = input.checkUrl
          ? (sanitizeTakeoverUrl(input.checkUrl) ?? input.checkUrl)
          : undefined;

        const takeover = this.orchestrator.createBrowserTakeover({
          sessionId: ctx.sessionId,
          botId: sess.botId,
          nodeId: targetNodeId,
          profileId: input.profileId,
          ...(lease ? { leaseId: lease.leaseId } : {}),
          origin: "bot_request",
          reason: redactSecrets(input.reason),
          ...(redactedHintUrl ? { hintUrl: redactedHintUrl } : {}),
          ...(safeCheckUrl ? { checkUrl: safeCheckUrl } : {}),
          ...(input.loginUrlPattern ? { loginUrlPattern: input.loginUrlPattern } : {}),
          ...(screenshotArtifactId ? { screenshotArtifactId } : {}),
        });

        if (lease) {
          this.pausedLeases.set(lease.leaseId, {
            takeoverId: takeover.id,
            sessionId: ctx.sessionId,
            nodeId: targetNodeId,
            profileId: input.profileId,
            pausedAt: Date.now(),
          });
          if (this.isNodeConnected(targetNodeId)) {
            await this.callNodeRpc(
              targetNodeId,
              "browser.pause_lease",
              { leaseId: lease.leaseId, takeoverId: takeover.id },
              { priority: "control", timeoutMs: 10_000 },
            ).catch(() => undefined);
          }
        }

        if (safeCheckUrl !== undefined || input.loginUrlPattern !== undefined) {
          try {
            this.orchestrator.upsertBrowserProfileMeta(targetNodeId, input.profileId, {
              ...(safeCheckUrl !== undefined ? { checkUrl: safeCheckUrl } : {}),
              ...(input.loginUrlPattern !== undefined ? { loginUrlPattern: input.loginUrlPattern } : {}),
            });
          } catch {
            // Non-fatal metadata upsert
          }
        }

        this.broadcastBrowserTakeoversUpdated("created", takeover);
        this.pushBrowserTakeoverCardToBoundChannels(takeover);

        return {
          takeoverId: takeover.id,
          status: takeover.status,
          leaseId: takeover.leaseId ?? null,
          nodeId: takeover.nodeId,
          profileId: takeover.profileId,
          mode: "async_handoff",
          ...(takeover.screenshotArtifactId ? { screenshotArtifactId: takeover.screenshotArtifactId } : {}),
          instruction: BROWSER_TAKEOVER_REQUEST_INSTRUCTION,
        };
      },
    );

    // ---------- Part D (v0.7.4): Native Desktop CUA MCP Tools (12 L1 tools with async per-app L2 scoping) ----------

    const resolveComputerNodeId = (args: Record<string, unknown>, sessionId: string): string => {
      const sess = this.orchestrator.getSession(sessionId);
      const explicit =
        typeof args.nodeId === "string" && args.nodeId.trim().length > 0 ? args.nodeId.trim() : "";
      const targetNodeId = explicit || sess?.nodeId || "";
      if (!targetNodeId) {
        throw new Error("NODE_REQUIRED: Unable to determine target nodeId for computer tool");
      }
      return targetNodeId;
    };

    const desktopCuaPointInputSchema = {
      type: "object",
      properties: {
        x: { type: "number" },
        y: { type: "number" },
        space: { type: "string", enum: [...DesktopCuaPointSpaceSchema.options] },
        screenshotId: { type: "string" },
      },
      required: ["x", "y", "space"],
    };

    const resolveDesktopCuaLevel = async (
      args: Record<string, unknown>,
      ctx: { sessionId: string; isReadOnlyL0: boolean },
      operation: DesktopCuaOperation,
      opts?: { detail?: string; validateArgs?: () => void; targetKind?: "window" | "app" },
    ): Promise<ControlledToolLevelDecision> => {
      // Hard L0 ceiling must never trigger node preflight RPCs; ControlledToolGateway blocks L1/L2 for L0.
      if (ctx.isReadOnlyL0) {
        return { level: "L1" };
      }
      opts?.validateArgs?.();
      const targetKind = opts?.targetKind ?? "window";
      const windowId =
        targetKind === "window" && typeof args.windowId === "string" ? args.windowId.trim() : "";
      const appId =
        typeof args.appId === "string" && args.appId.trim().length > 0 ? args.appId.trim() : undefined;
      if (targetKind === "app") {
        if (!appId) {
          throw new Error("INVALID_ARGUMENT: `appId` must be a non-empty string");
        }
      } else if (!windowId) {
        throw new Error("INVALID_ARGUMENT: `windowId` must be a non-empty string");
      }
      const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
      const preflightParams = DesktopCuaPreflightParamsSchema.parse(
        targetKind === "app"
          ? { appId, operation }
          : {
              windowId,
              ...(appId ? { appId } : {}),
              operation,
            },
      );
      const rawPreflight = await this.callDesktopCuaRpc<unknown>(
        targetNodeId,
        "computer.preflight",
        preflightParams,
        { timeoutMs: 20_000 },
      );
      const preflight = DesktopCuaPreflightResultSchema.parse(rawPreflight);

      if (preflight.policyDecision === "deny" || !preflight.allowed) {
        const reason: DesktopCuaErrorCode = preflight.reason ?? "APP_NOT_ALLOWLISTED";
        const targetLabel = preflight.app?.appId ?? (targetKind === "app" ? appId! : windowId);
        throw new DesktopCuaHubError(
          reason,
          `Desktop CUA ${operation} blocked for "${targetLabel}"`,
          {
            ...(windowId ? { windowId } : {}),
            ...(preflight.app?.appId
              ? { appId: preflight.app.appId }
              : appId
                ? { appId }
                : {}),
          },
        );
      }

      if (preflight.policyDecision === "allow_l1") {
        return { level: "L1" };
      }

      const verifiedAppId = preflight.app?.appId?.trim() || "unknown";
      return {
        level: "L2",
        approvalScopeKey: verifiedAppId,
        denyAllowSession: preflight.denyAllowSession || verifiedAppId === "unknown",
        summary: buildDesktopCuaApprovalSummary({
          operation,
          appId: verifiedAppId,
          windowTitle: preflight.windowTitle,
          ...(opts?.detail ? { detail: opts.detail } : {}),
        }),
      };
    };

    // 1. L1: Query Desktop CUA capabilities & permission state on a Node
    this.tools.registerTool(
      {
        name: "nous_computer_capabilities",
        description:
          "Inspect Native Desktop CUA capabilities, OS helper availability, session lock state, and Accessibility/Screen Recording permissions on a Node (defaults to caller session's Node).",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            refresh: { type: "boolean", description: "Re-probe live Desktop CUA capabilities" },
          },
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaCapabilitiesParamsSchema.parse({
          ...(args.refresh !== undefined ? { refresh: args.refresh } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaCapabilities>(
          targetNodeId,
          "computer.capabilities",
          params,
          { timeoutMs: 15_000 },
        );
        const caps = DesktopCuaCapabilitiesSchema.parse(raw);
        return { nodeId: targetNodeId, ...caps };
      },
    );

    // 2. L1: List running desktop applications with verified OS identities
    this.tools.registerTool(
      {
        name: "nous_computer_apps",
        description:
          "List running desktop applications with OS-verified identities (bundleId / canonical executablePath / PID) on a Node.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            includeBackground: { type: "boolean", description: "Include background apps without visible windows" },
          },
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaAppsParamsSchema.parse({
          ...(args.includeBackground !== undefined ? { includeBackground: args.includeBackground } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaAppsResult>(
          targetNodeId,
          "computer.apps",
          params,
          { timeoutMs: 20_000 },
        );
        const parsed = DesktopCuaAppsResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
    );

    // 3. L1: List desktop windows (optionally filtered by appId)
    this.tools.registerTool(
      {
        name: "nous_computer_windows",
        description:
          "List open desktop windows with OS-verified app identities, logical bounds, DPI scale, and focus/elevation state.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            appId: { type: "string", description: "Optional verified appId / bundleId filter" },
            includeMinimized: { type: "boolean", description: "Include minimized windows (default true)" },
          },
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaWindowsParamsSchema.parse({
          ...(typeof args.appId === "string" && args.appId.trim().length > 0
            ? { appId: args.appId.trim() }
            : {}),
          ...(args.includeMinimized !== undefined ? { includeMinimized: args.includeMinimized } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaWindowsResult>(
          targetNodeId,
          "computer.windows",
          params,
          { timeoutMs: 20_000 },
        );
        const parsed = DesktopCuaWindowsResultSchema.parse(raw);
        return {
          nodeId: targetNodeId,
          windows: parsed.windows.map((w) => ({
            ...w,
            title: redactSecrets(w.title),
          })),
        };
      },
    );

    // 4. L1 / per-app L2: Capture redacted Accessibility tree snapshot (optional delta treeDiff)
    this.tools.registerTool(
      {
        name: "nous_computer_snapshot",
        description:
          "Read a password-redacted Accessibility tree snapshot (with @uN element refs and optional delta treeDiff) for a desktop window. Allowlisted apps run at L1; unlisted apps escalate to per-app L2 approval or are denied.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId from nous_computer_windows" },
            maxDepth: { type: "integer", minimum: 1, maximum: 16 },
            interactiveOnly: { type: "boolean" },
            delta: { type: "boolean" },
            baseSnapshotId: { type: "string" },
          },
          required: ["windowId"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaSnapshotParamsSchema.parse({
          windowId: args.windowId,
          ...(args.maxDepth !== undefined ? { maxDepth: args.maxDepth } : {}),
          ...(args.interactiveOnly !== undefined ? { interactiveOnly: args.interactiveOnly } : {}),
          ...(args.delta !== undefined ? { delta: args.delta } : {}),
          ...(typeof args.baseSnapshotId === "string" && args.baseSnapshotId.trim().length > 0
            ? { baseSnapshotId: args.baseSnapshotId.trim() }
            : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaSnapshotResult>(
          targetNodeId,
          "computer.snapshot",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaSnapshotResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => ({
        summary: `Capture Desktop CUA accessibility snapshot of window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_snapshot(windowId=${String(args.windowId ?? "")}, interactiveOnly=${String(args.interactiveOnly ?? true)}, delta=${String(args.delta ?? false)})`,
        matchedSnippet: `windowId=${String(args.windowId ?? "")}`,
      }),
      {
        resolveLevel: (args, ctx) => resolveDesktopCuaLevel(args, ctx, "read"),
      },
    );

    // 5. L1 / per-app L2: Capture password-masked window screenshot stored in ArtifactStore (15m TTL, zero raw base64)
    this.tools.registerTool(
      {
        name: "nous_computer_screenshot",
        description:
          "Capture a password-masked screenshot of a desktop window. Stores image bytes in Hub ArtifactStore with a 15-minute TTL and returns compact metadata + ArtifactRef (never raw base64).",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId from nous_computer_windows" },
            annotated: { type: "boolean", description: "Overlay @uN element labels after password redaction" },
            format: { type: "string", enum: ["jpeg", "png"] },
            quality: { type: "integer", minimum: 30, maximum: 95 },
            maxWidth: { type: "integer", minimum: 320, maximum: 1920 },
          },
          required: ["windowId"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaScreenshotParamsSchema.parse({
          windowId: args.windowId,
          ...(args.annotated !== undefined ? { annotated: args.annotated } : {}),
          ...(args.format !== undefined ? { format: args.format } : {}),
          ...(args.quality !== undefined ? { quality: args.quality } : {}),
          ...(args.maxWidth !== undefined ? { maxWidth: args.maxWidth } : {}),
        });
        const raw = await this.callDesktopCuaRpc<unknown>(
          targetNodeId,
          "computer.screenshot",
          params,
          { timeoutMs: 30_000 },
        );
        return this.materializeDesktopCuaScreenshot(raw, {
          nodeId: targetNodeId,
          sessionId: ctx.sessionId,
        });
      },
      (args) => ({
        summary: `Capture Desktop CUA screenshot of window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_screenshot(windowId=${String(args.windowId ?? "")}, annotated=${String(args.annotated ?? false)}, format=${String(args.format ?? "jpeg")})`,
        matchedSnippet: `windowId=${String(args.windowId ?? "")}`,
      }),
      {
        resolveLevel: (args, ctx) => resolveDesktopCuaLevel(args, ctx, "screenshot"),
      },
    );

    // 6. L1 / per-app L2: Click (left / double / right) on an element ref or image/normalized point
    this.tools.registerTool(
      {
        name: "nous_computer_click",
        description:
          "Click (left, double, or right) a desktop UI element by @uN target ref or screenshot/window coordinates.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
            target: { type: "string", description: "Element ref (e.g. '@u1') from nous_computer_snapshot" },
            snapshotId: { type: "string", description: "Snapshot ID used for element freshness validation" },
            point: desktopCuaPointInputSchema,
            button: { type: "string", enum: ["left", "double", "right"] },
            focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          },
          required: ["windowId"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const rawButton = typeof args.button === "string" ? args.button.trim() : "left";
        let action: "click" | "double_click" | "right_click";
        if (rawButton === "left" || rawButton === "") {
          action = "click";
        } else if (rawButton === "double") {
          action = "double_click";
        } else if (rawButton === "right") {
          action = "right_click";
        } else {
          throw new Error(
            `INVALID_ARGUMENT: \`button\` must be "left", "double", or "right" (got "${rawButton}")`,
          );
        }
        const target =
          typeof args.target === "string" && args.target.trim().length > 0 ? args.target.trim() : undefined;
        if (!target && args.point === undefined) {
          throw new Error("INVALID_ARGUMENT: `nous_computer_click` requires either `target` or `point`");
        }
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action,
          ...(target ? { target } : {}),
          ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
            ? { snapshotId: args.snapshotId.trim() }
            : {}),
          ...(args.point !== undefined ? { point: args.point } : {}),
          ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => {
        const btn = typeof args.button === "string" && args.button.trim() ? args.button.trim() : "left";
        const target = typeof args.target === "string" && args.target.trim() ? args.target.trim() : "point";
        return {
          summary: `Desktop CUA click (${btn}) on window "${String(args.windowId ?? "")}" (${target})`,
          commandPreview: `nous_computer_click(windowId=${String(args.windowId ?? "")}, button=${btn}, target=${target})`,
          matchedSnippet: `click:${btn}:${target}`,
        };
      },
      {
        resolveLevel: (args, ctx) =>
          resolveDesktopCuaLevel(args, ctx, "write", {
            validateArgs: () => {
              const rawButton = typeof args.button === "string" ? args.button.trim() : "left";
              if (rawButton !== "" && rawButton !== "left" && rawButton !== "double" && rawButton !== "right") {
                throw new Error(
                  `INVALID_ARGUMENT: \`button\` must be "left", "double", or "right" (got "${rawButton}")`,
                );
              }
              const hasTarget = typeof args.target === "string" && args.target.trim().length > 0;
              if (!hasTarget && args.point === undefined) {
                throw new Error("INVALID_ARGUMENT: `nous_computer_click` requires either `target` or `point`");
              }
            },
          }),
      },
    );

    // 7. L1 / per-app L2: Type or set text into a non-password UI field (raw text redacted everywhere)
    this.tools.registerTool(
      {
        name: "nous_computer_type_text",
        description:
          "Type or set text in a non-password desktop UI control (`type_text` or `set_value`). Password fields are blocked (`PASSWORD_FIELD_BLOCKED`) and raw text is never written to approval summaries or SQLite logs.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
            target: { type: "string", description: "Optional @uN target element ref" },
            snapshotId: { type: "string", description: "Optional snapshotId for element freshness validation" },
            text: { type: "string", description: "Text to type or set (redacted in summaries and logs)" },
            mode: { type: "string", enum: ["type_text", "set_value"] },
            focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          },
          required: ["windowId", "text"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        if (typeof args.text !== "string") {
          throw new Error("INVALID_ARGUMENT: `text` must be a string");
        }
        const rawMode = typeof args.mode === "string" ? args.mode.trim() : "type_text";
        let action: "type_text" | "set_value";
        if (rawMode === "type_text" || rawMode === "") {
          action = "type_text";
        } else if (rawMode === "set_value") {
          action = "set_value";
        } else {
          throw new Error(
            `INVALID_ARGUMENT: \`mode\` must be "type_text" or "set_value" (got "${rawMode}")`,
          );
        }
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action,
          ...(typeof args.target === "string" && args.target.trim().length > 0
            ? { target: args.target.trim() }
            : {}),
          ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
            ? { snapshotId: args.snapshotId.trim() }
            : {}),
          text: args.text,
          ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
        });
        try {
          const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
            targetNodeId,
            "computer.action",
            params,
            { timeoutMs: 30_000 },
          );
          const parsed = DesktopCuaActionResultSchema.parse(raw);
          return { nodeId: targetNodeId, ...parsed };
        } catch (err) {
          const rawMsg = err instanceof Error ? err.message : String(err);
          const safeMsg = scrubRawTextFromErrorMessage(rawMsg, args.text);
          if (safeMsg !== rawMsg) {
            const cuaCode = extractDesktopCuaErrorCode(err);
            if (cuaCode) {
              throw new DesktopCuaHubError(cuaCode, safeMsg);
            }
            throw new Error(safeMsg);
          }
          throw err;
        }
      },
      (args) => {
        const mode = args.mode === "set_value" ? "set_value" : "type_text";
        const textLen = typeof args.text === "string" ? args.text.length : 0;
        const redactedText = formatRedactedDesktopCuaText(textLen);
        const target =
          typeof args.target === "string" && args.target.trim().length > 0 ? args.target.trim() : "";
        return {
          summary: `Desktop CUA ${mode} on window "${String(args.windowId ?? "")}": ${redactedText}`,
          commandPreview: `nous_computer_type_text(windowId=${String(args.windowId ?? "")}${target ? `, target=${target}` : ""}, mode=${mode}, text=${redactedText})`,
          matchedSnippet: redactedText,
        };
      },
      {
        resolveLevel: (args, ctx) => {
          const mode = args.mode === "set_value" ? "set_value" : "type_text";
          const textLen = typeof args.text === "string" ? args.text.length : 0;
          return resolveDesktopCuaLevel(args, ctx, "write", {
            detail: `${mode} ${formatRedactedDesktopCuaText(textLen)}`,
            validateArgs: () => {
              if (typeof args.text !== "string") {
                throw new Error("INVALID_ARGUMENT: `text` must be a string");
              }
              const rawMode = typeof args.mode === "string" ? args.mode.trim() : "type_text";
              if (rawMode !== "" && rawMode !== "type_text" && rawMode !== "set_value") {
                throw new Error(
                  `INVALID_ARGUMENT: \`mode\` must be "type_text" or "set_value" (got "${rawMode}")`,
                );
              }
            },
          });
        },
      },
    );

    // 8. L1 / per-app L2: Press a key or key chord in a desktop window
    this.tools.registerTool(
      {
        name: "nous_computer_press_key",
        description: "Send a keyboard key or shortcut chord (e.g. ['Enter'] or ['Meta', 's']) to a desktop window.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
            keys: {
              type: "array",
              items: { type: "string" },
              minItems: 1,
              maxItems: 8,
              description: "Key names / modifiers (1..8 items)",
            },
            focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          },
          required: ["windowId", "keys"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        if (
          !Array.isArray(args.keys) ||
          args.keys.length === 0 ||
          args.keys.length > 8 ||
          args.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
        ) {
          throw new Error("INVALID_ARGUMENT: `keys` must be a non-empty array of 1..8 key strings");
        }
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action: "press_key",
          keys: args.keys,
          ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => {
        const keysPreview = Array.isArray(args.keys)
          ? args.keys.map((k) => String(k)).slice(0, 8).join("+")
          : "";
        return {
          summary: `Desktop CUA press_key (${keysPreview}) on window "${String(args.windowId ?? "")}"`,
          commandPreview: `nous_computer_press_key(windowId=${String(args.windowId ?? "")}, keys=[${keysPreview}])`,
          matchedSnippet: keysPreview || "press_key",
        };
      },
      {
        resolveLevel: (args, ctx) =>
          resolveDesktopCuaLevel(args, ctx, "write", {
            validateArgs: () => {
              if (
                !Array.isArray(args.keys) ||
                args.keys.length === 0 ||
                args.keys.length > 8 ||
                args.keys.some((k) => typeof k !== "string" || k.trim().length === 0)
              ) {
                throw new Error("INVALID_ARGUMENT: `keys` must be a non-empty array of 1..8 key strings");
              }
            },
          }),
      },
    );

    // 9. L1 / per-app L2: Scroll within a desktop window or element
    this.tools.registerTool(
      {
        name: "nous_computer_scroll",
        description: "Scroll a desktop window or target element in a given direction.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
            target: { type: "string", description: "Optional @uN target element ref" },
            snapshotId: { type: "string" },
            point: desktopCuaPointInputSchema,
            direction: { type: "string", enum: [...DesktopCuaScrollDirectionSchema.options] },
            amount: { type: "integer", minimum: 1, maximum: 20_000 },
            focusPolicy: { type: "string", enum: [...DesktopCuaFocusPolicySchema.options] },
          },
          required: ["windowId", "direction"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const dirParsed = DesktopCuaScrollDirectionSchema.safeParse(args.direction);
        if (!dirParsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: \`direction\` must be one of ${DesktopCuaScrollDirectionSchema.options.join(", ")}`,
          );
        }
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action: "scroll",
          ...(typeof args.target === "string" && args.target.trim().length > 0
            ? { target: args.target.trim() }
            : {}),
          ...(typeof args.snapshotId === "string" && args.snapshotId.trim().length > 0
            ? { snapshotId: args.snapshotId.trim() }
            : {}),
          ...(args.point !== undefined ? { point: args.point } : {}),
          direction: dirParsed.data,
          ...(args.amount !== undefined ? { amount: args.amount } : {}),
          ...(args.focusPolicy !== undefined ? { focusPolicy: args.focusPolicy } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => ({
        summary: `Desktop CUA scroll (${String(args.direction ?? "")}) on window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_scroll(windowId=${String(args.windowId ?? "")}, direction=${String(args.direction ?? "")}, amount=${String(args.amount ?? "default")})`,
        matchedSnippet: `scroll:${String(args.direction ?? "")}`,
      }),
      {
        resolveLevel: (args, ctx) =>
          resolveDesktopCuaLevel(args, ctx, "write", {
            validateArgs: () => {
              if (!DesktopCuaScrollDirectionSchema.safeParse(args.direction).success) {
                throw new Error(
                  `INVALID_ARGUMENT: \`direction\` must be one of ${DesktopCuaScrollDirectionSchema.options.join(", ")}`,
                );
              }
            },
          }),
      },
    );

    // 10. L1 / per-app L2: Bring a desktop window to the foreground
    this.tools.registerTool(
      {
        name: "nous_computer_focus",
        description: "Focus / bring a desktop window to the foreground.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
          },
          required: ["windowId"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action: "focus",
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 20_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => ({
        summary: `Desktop CUA focus window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_focus(windowId=${String(args.windowId ?? "")})`,
        matchedSnippet: `focus:${String(args.windowId ?? "")}`,
      }),
      {
        resolveLevel: (args, ctx) => resolveDesktopCuaLevel(args, ctx, "write"),
      },
    );

    // 11. L1 / per-app L2: Move and/or resize a desktop window
    this.tools.registerTool(
      {
        name: "nous_computer_move_resize",
        description: "Move and/or resize a desktop window to the specified logical bounds.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            windowId: { type: "string", description: "Target windowId" },
            bounds: {
              type: "object",
              properties: {
                x: { type: "number" },
                y: { type: "number" },
                width: { type: "number", minimum: 0 },
                height: { type: "number", minimum: 0 },
              },
              required: ["x", "y", "width", "height"],
            },
          },
          required: ["windowId", "bounds"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        if (!args.bounds || typeof args.bounds !== "object" || Array.isArray(args.bounds)) {
          throw new Error("INVALID_ARGUMENT: `bounds` must be an object with { x, y, width, height }");
        }
        const params = DesktopCuaActionParamsSchema.parse({
          windowId: args.windowId,
          action: "move_resize",
          bounds: args.bounds,
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 20_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => ({
        summary: `Desktop CUA move_resize window "${String(args.windowId ?? "")}"`,
        commandPreview: `nous_computer_move_resize(windowId=${String(args.windowId ?? "")}, bounds=${JSON.stringify(args.bounds ?? {})})`,
        matchedSnippet: `move_resize:${String(args.windowId ?? "")}`,
      }),
      {
        resolveLevel: (args, ctx) =>
          resolveDesktopCuaLevel(args, ctx, "write", {
            validateArgs: () => {
              if (!args.bounds || typeof args.bounds !== "object" || Array.isArray(args.bounds)) {
                throw new Error(
                  "INVALID_ARGUMENT: `bounds` must be an object with { x, y, width, height }",
                );
              }
            },
          }),
      },
    );

    // 12. L1 / per-app L2: Launch a desktop application by appId (app name / Bundle ID / .desktop ID / executable path)
    this.tools.registerTool(
      {
        name: "nous_computer_launch_app",
        description:
          "Launch a desktop application by appId (app name, macOS Bundle ID, Linux .desktop ID, or executable path). Allowlisted apps with allowWrite=true run at L1; unlisted or read-only allowlisted apps escalate to per-app L2 approval or are denied; hard-denylisted apps are unconditionally blocked.",
        level: "L1",
        group: "computer",
        inputSchema: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Optional target Node ID (defaults to current session's Node)" },
            appId: {
              type: "string",
              description:
                "Target application identifier to launch (app name, macOS Bundle ID, Linux .desktop ID, or executable path)",
            },
          },
          required: ["appId"],
        },
      },
      async (args, ctx) => {
        const targetNodeId = resolveComputerNodeId(args, ctx.sessionId);
        const appId = typeof args.appId === "string" ? args.appId.trim() : "";
        if (!appId) {
          throw new Error("INVALID_ARGUMENT: `appId` must be a non-empty string");
        }
        const params = DesktopCuaActionParamsSchema.parse({
          action: "launch_app",
          appId,
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          targetNodeId,
          "computer.action",
          params,
          { timeoutMs: 30_000 },
        );
        const parsed = DesktopCuaActionResultSchema.parse(raw);
        return { nodeId: targetNodeId, ...parsed };
      },
      (args) => {
        const safeAppId = typeof args.appId === "string" ? args.appId.trim() : "";
        return {
          summary: `Desktop CUA launch_app "${safeAppId}"`,
          commandPreview: `nous_computer_launch_app(appId=${safeAppId})`,
          matchedSnippet: `launch_app:${safeAppId}`,
        };
      },
      {
        resolveLevel: (args, ctx) =>
          resolveDesktopCuaLevel(args, ctx, "write", {
            targetKind: "app",
            detail: "launch_app",
          }),
      },
    );

    // ---------- Scheduling Tools (One-Shot Delayed Wakeups) ----------

    this.tools.registerTool(
      {
        name: "nous_schedule_wakeup",
        description:
          "Schedule a one-shot delayed self-wakeup turn for the current session (or another active session in the same bot/tree) after an external async operation (CI, deploy, delayed check) without burning turns polling. Provide exactly one of delaySeconds (10..604800) or runAt (ISO-8601).",
        level: "L1",
        group: "scheduling",
        inputSchema: {
          type: "object",
          properties: {
            delaySeconds: {
              type: "number",
              minimum: 10,
              maximum: 604800,
              description: "Delay in seconds (10 to 604800 / 7 days). Mutually exclusive with runAt.",
            },
            runAt: {
              type: "string",
              description: "Future ISO-8601 timestamp (e.g. '2026-12-26T18:00:00Z'). Mutually exclusive with delaySeconds.",
            },
            prompt: {
              type: "string",
              description: "Wakeup prompt injected when the timer fires.",
            },
            title: {
              type: "string",
              description: "Optional concise label for this wakeup.",
            },
            targetSessionId: {
              type: "string",
              description: "Optional target session ID (defaults to current session).",
            },
            autoDelete: {
              type: "boolean",
              description: "Optional: remove row automatically after firing (default false, keeps audit history).",
            },
          },
          required: ["prompt"],
        },
      },
      async (args, ctx) => {
        const parsed = ScheduleWakeupInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
          );
        }
        const input = parsed.data;
        const now = Date.now();
        let runAtMs: number;
        if (input.delaySeconds !== undefined) {
          runAtMs = now + Math.round(input.delaySeconds * 1000);
        } else {
          const parsedMs = Date.parse(input.runAt!);
          if (!Number.isFinite(parsedMs)) {
            throw new Error(`INVALID_RUN_AT: Unable to parse ISO-8601 timestamp "${input.runAt}"`);
          }
          if (parsedMs <= now) {
            throw new Error(`INVALID_RUN_AT: runAt must be in the future (got "${input.runAt}")`);
          }
          runAtMs = Math.trunc(parsedMs);
        }

        const callerSess = this.orchestrator.getSession(ctx.sessionId);
        if (!callerSess) {
          throw new Error(`SESSION_NOT_FOUND: Unknown caller session "${ctx.sessionId}"`);
        }

        const targetSessionId = input.targetSessionId?.trim() || ctx.sessionId;
        const targetSess = this.orchestrator.getSession(targetSessionId);
        if (!targetSess) {
          throw new Error(`SESSION_NOT_FOUND: Unknown target session "${targetSessionId}"`);
        }
        if (targetSess.status === "closed" || targetSess.rolledOverTo !== null) {
          throw new Error(`SESSION_CLOSED: Target session "${targetSessionId}" is closed or rolled over`);
        }
        if (
          targetSess.id !== callerSess.id &&
          targetSess.botId !== callerSess.botId &&
          targetSess.rootSessionId !== callerSess.rootSessionId
        ) {
          throw new Error(
            `FORBIDDEN_TARGET_SESSION: Cannot schedule wakeup for unrelated session "${targetSessionId}"`,
          );
        }
        if (this.orchestrator.isReadOnlyOrNonOwnerSession(targetSess.id)) {
          throw new Error(
            `FORBIDDEN_BY_L0_POLICY: Cannot schedule wakeup into L0 read-only session "${targetSessionId}"`,
          );
        }

        const targetBot = this.orchestrator.getBot(targetSess.botId);
        const cwd =
          this.sessionLastCwd.get(targetSess.id) ??
          targetSess.worktreePath ??
          targetBot?.homeDir;
        const derivedTitle =
          input.title?.trim() ||
          input.prompt.trim().replace(/\s+/g, " ").slice(0, 64) ||
          "Scheduled wakeup";

        try {
          const job = this.orchestrator.createCronJob({
            name: derivedTitle,
            scheduleMode: "once",
            cronExpr: "",
            runAt: runAtMs,
            autoDelete: input.autoDelete ?? false,
            kind: "turn",
            botId: targetSess.botId,
            sessionId: targetSess.id,
            ...(cwd ? { cwd } : {}),
            prompt: input.prompt,
          });

          return {
            ok: true,
            wakeupId: job.id,
            runAt: new Date(job.runAt!).toISOString(),
            runAtMs: job.runAt,
            targetSessionId: job.sessionId ?? targetSess.id,
            mode: "once" as const,
          };
        } catch (err) {
          if (err instanceof GuardrailError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
      },
    );

    this.tools.registerTool(
      {
        name: "nous_schedule_list",
        description:
          "List one-shot delayed wakeups scheduled for the current session (default) or bot. Defaults to active pending wakeups only.",
        level: "L0",
        group: "scheduling",
        inputSchema: {
          type: "object",
          properties: {
            scope: {
              type: "string",
              enum: ["session", "bot"],
              description: "Scope of wakeups to list ('session' default, or 'bot').",
            },
            includeCompleted: {
              type: "boolean",
              description: "Include already fired or cancelled one-shot wakeups (default false).",
            },
          },
        },
      },
      async (args, ctx) => {
        const scope = args.scope === "bot" ? "bot" : "session";
        const includeCompleted = args.includeCompleted === true;
        const jobs = this.orchestrator.listCronJobs({
          scheduleMode: "once",
          ...(scope === "bot" ? { botId: ctx.botId } : { sessionId: ctx.sessionId }),
          activeOnly: !includeCompleted,
        });
        return {
          ok: true,
          scope,
          wakeups: jobs.map((j) => ({
            wakeupId: j.id,
            title: j.name,
            prompt: j.prompt ?? "",
            runAt: j.runAt ? new Date(j.runAt).toISOString() : null,
            runAtMs: j.runAt ?? null,
            targetSessionId: j.sessionId ?? null,
            botId: j.botId ?? null,
            enabled: j.enabled,
            firedAt: j.firedAt ? new Date(j.firedAt).toISOString() : null,
            firedAtMs: j.firedAt ?? null,
            mode: j.scheduleMode,
            createdAt: j.createdAt,
          })),
        };
      },
    );

    this.tools.registerTool(
      {
        name: "nous_schedule_cancel",
        description:
          "Cancel a pending one-shot delayed wakeup by wakeupId (scoped to the caller's session or bot).",
        level: "L1",
        group: "scheduling",
        inputSchema: {
          type: "object",
          properties: {
            wakeupId: {
              type: "string",
              description: "The wakeupId returned by nous_schedule_wakeup.",
            },
          },
          required: ["wakeupId"],
        },
      },
      async (args, ctx) => {
        const wakeupId = typeof args.wakeupId === "string" ? args.wakeupId.trim() : "";
        if (!wakeupId) {
          throw new Error("INVALID_ARGUMENT: wakeupId is required");
        }
        try {
          const res = this.orchestrator.cancelOneShotWakeup(wakeupId, {
            sessionId: ctx.sessionId,
            botId: ctx.botId,
          });
          return {
            ok: true,
            wakeupId: res.job.id,
            cancelled: res.cancelled,
            ...(res.alreadyFired ? { alreadyFired: true } : {}),
          };
        } catch (err) {
          if (err instanceof GuardrailError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }
      },
    );

    // ---------- Structured Decision Cards Tool ----------

    this.tools.registerTool(
      {
        name: "nous_ask_decision",
        description:
          "Ask the human owner a structured single-select or multi-select question (2..8 options, with optional custom text fallback) via an interactive Decision Card in both chat and the Needs You inbox. Returns immediately with an async_handoff receipt; stop further tool calls and end your turn so Hub pauses the session and resumes automatically once answered.",
        level: "L1",
        group: "decisions",
        inputSchema: {
          type: "object",
          properties: {
            title: { type: "string", description: "Concise card heading (max 160 chars)." },
            question: { type: "string", description: "Single focused question for the owner (max 300 chars)." },
            contextMd: {
              type: "string",
              description: "Optional concise Markdown summary providing decision context.",
            },
            options: {
              type: "array",
              minItems: 2,
              maxItems: 8,
              items: {
                type: "object",
                properties: {
                  id: { type: "string", description: "Optional stable option identifier." },
                  label: { type: "string", description: "Short option label shown on button/checkbox." },
                  description: { type: "string", description: "Optional concise tradeoff or explanation." },
                  recommended: { type: "boolean", description: "Highlight as the recommended option." },
                },
                required: ["label"],
              },
            },
            multiSelect: {
              type: "boolean",
              description: "Allow selecting multiple options (default false).",
            },
            allowCustomText: {
              type: "boolean",
              description: "Allow the owner to provide a freeform custom text answer (default true).",
            },
          },
          required: ["title", "question", "options"],
        },
      },
      async (args, ctx) => {
        const parsed = AskDecisionInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
          );
        }
        const input = parsed.data;
        const safeTitle = redactSecrets(input.title);
        const safeQuestion = redactSecrets(input.question);
        const safeContextMd = input.contextMd ? redactSecrets(input.contextMd) : undefined;
        const safeOptions = input.options.map((opt) => ({
          ...(opt.id ? { id: opt.id } : {}),
          label: redactSecrets(opt.label),
          ...(opt.description ? { description: redactSecrets(opt.description) } : {}),
          ...(opt.recommended === true ? { recommended: true } : {}),
        }));

        let decision: DecisionRequestRecord;
        try {
          decision = this.orchestrator.createDecisionRequest({
            sessionId: ctx.sessionId,
            botId: ctx.botId,
            title: safeTitle,
            ...(safeContextMd ? { contextMd: safeContextMd } : {}),
            question: safeQuestion,
            options: safeOptions,
            multiSelect: input.multiSelect,
            allowCustomText: input.allowCustomText,
          });
        } catch (err) {
          if (err instanceof GuardrailError) {
            throw new Error(`${err.code}: ${err.message}`);
          }
          throw err;
        }

        this.broadcastDecisionsUpdated("created", decision);

        return {
          ok: true,
          mode: "async_handoff" as const,
          decisionId: decision.id,
          status: decision.status,
          instruction:
            "Decision card sent to owner. Stop further tool calls and end your turn; Hub will automatically resume this session once the owner answers.",
        };
      },
    );

    // ---------- Privileged Opt-In Self-Lifecycle Management Tool (`lifecycle` group) ----------

    this.tools.registerTool(
      {
        name: "nous_lifecycle_manage",
        description:
          "Manage Nous self-lifecycle operations (status, detached restart, or detached upgrade with anti-brick rollback and post-restart session resume). Gated behind explicit `lifecycle` toolGroup opt-in; hard-blocked for L0; restart and upgrade ALWAYS require explicit owner L2 approval.",
        level: "L1",
        group: "lifecycle",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["status", "restart", "upgrade"],
              description: "Lifecycle action: status (read-only), restart (L2), or upgrade (L2).",
            },
            operationId: {
              type: "string",
              description: "Optional operation ID (lcr_...) for action='status'.",
            },
            target: {
              type: "string",
              enum: ["hub", "node", "all"],
              description: "Target service scope (default 'all').",
            },
            fromRelease: {
              type: "string",
              description: "Official release tag (e.g. 'v0.8.0') for action='upgrade'. Mutually exclusive with fromLocal.",
            },
            fromLocal: {
              type: "string",
              description: "Local built runtime directory or Git ref for action='upgrade'. Mutually exclusive with fromRelease.",
            },
            healthTimeoutSec: {
              type: "number",
              minimum: 1,
              maximum: 600,
              description: "Anti-brick health watchdog timeout in seconds (default 30).",
            },
            noRollback: {
              type: "boolean",
              description: "Disable automatic anti-brick rollback on upgrade health failure (default false).",
            },
          },
          required: ["action"],
        },
      },
      async (args, ctx) => {
        const parsed = LifecycleManageToolInputSchema.safeParse(args);
        if (!parsed.success) {
          throw new Error(
            `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
          );
        }
        const input = parsed.data;
        if (input.action === "status") {
          const payload = this.buildLifecycleStatusPayload(input.operationId, 10);
          if (input.operationId && !payload) {
            throw new Error(`LIFECYCLE_OPERATION_NOT_FOUND: Unknown operation "${input.operationId}"`);
          }
          return payload;
        }

        const receipt = await this.launchLifecycleOperation({
          action: input.action,
          profile: this.profileName,
          target: input.target,
          fromRelease: input.fromRelease,
          fromLocal: input.fromLocal,
          healthTimeoutSec: input.healthTimeoutSec,
          noRollback: input.noRollback,
          detached: true,
          reportSessionId: ctx.sessionId,
          reportBotId: ctx.botId,
        });

        return {
          ...receipt,
          instruction:
            input.action === "upgrade"
              ? "Detached self-upgrade launched with anti-brick watchdog and rollback protection. Stop further tool calls and end your turn gracefully; Hub will automatically resume this session with the verified outcome (or rollback diagnostics) after restart."
              : "Detached self-restart launched. Stop further tool calls and end your turn gracefully; Hub will automatically resume this session once services come back healthy.",
        };
      },
      (args) => {
        const action = typeof args.action === "string" ? args.action.trim() : "unknown";
        const target = typeof args.target === "string" ? args.target.trim() : "all";
        const ref =
          typeof args.fromRelease === "string" && args.fromRelease.trim()
            ? `release:${args.fromRelease.trim()}`
            : typeof args.fromLocal === "string" && args.fromLocal.trim()
              ? `local:${args.fromLocal.trim()}`
              : "restart";
        return {
          summary:
            action === "upgrade"
              ? `Self-upgrade Nous (${ref}, target=${target}, rollback=${args.noRollback === true ? "disabled" : "enabled"})`
              : `Self-restart Nous (target=${target})`,
          commandPreview: `nous_lifecycle_manage(action=${action}, target=${target}, source=${ref})`,
          matchedRule: `hub_tool:nous_lifecycle_manage:${action}`,
          matchedSnippet: `${action}:${target}:${ref}`,
        };
      },
      {
        resolveLevel: (args) => {
          const parsed = LifecycleManageToolInputSchema.safeParse(args);
          if (!parsed.success) {
            throw new Error(
              `INVALID_ARGUMENT: ${parsed.error.issues.map((i) => `${i.path.join(".") || "args"}: ${i.message}`).join("; ")}`,
            );
          }
          if (parsed.data.action === "status") {
            return "L1";
          }
          const ref = parsed.data.fromRelease ?? parsed.data.fromLocal ?? "restart";
          return {
            level: "L2",
            approvalScopeKey: parsed.data.action,
            denyAllowSession: true,
            summary:
              parsed.data.action === "upgrade"
                ? `Self-upgrade Nous (${ref}, target=${parsed.data.target})`
                : `Self-restart Nous (target=${parsed.data.target})`,
          };
        },
      },
    );
  }

  // ---------- Self-Lifecycle Execution, Status & Post-Restart Resume ----------

  private get localHealthBaseUrl(): string {
    const dialHost = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
    return `http://${dialHost}:${this.boundPort}`;
  }

  private readLifecycleStatusFile(operationId: string): LifecycleStatusFile | null {
    if (!this.profileLogsDir) return null;
    const safeId = basename(operationId.trim());
    const filePath = join(this.profileLogsDir, `lifecycle-${safeId}.status.json`);
    if (!existsSync(filePath)) return null;
    try {
      const parsed = LifecycleStatusFileSchema.safeParse(JSON.parse(readFileSync(filePath, "utf-8")));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  }

  private listLifecycleStatusFilesOnDisk(limit = 50): LifecycleStatusFile[] {
    if (!this.profileLogsDir || !existsSync(this.profileLogsDir)) return [];
    const out: LifecycleStatusFile[] = [];
    for (const name of readdirSync(this.profileLogsDir)) {
      if (!name.startsWith("lifecycle-") || !name.endsWith(".status.json")) continue;
      try {
        const parsed = LifecycleStatusFileSchema.safeParse(
          JSON.parse(readFileSync(join(this.profileLogsDir, name), "utf-8")),
        );
        if (parsed.success) out.push(parsed.data);
      } catch {
        // Ignore partial/malformed files
      }
    }
    out.sort((a, b) => b.startedAt - a.startedAt);
    return out.slice(0, Math.max(1, Math.min(200, Math.trunc(limit))));
  }

  private isPidAlive(pid?: number): boolean {
    if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  private readBoundedLogExcerpt(logPath: string | null | undefined, maxBytes = 2048): string | null {
    if (!logPath || !existsSync(logPath)) return null;
    try {
      const raw = readFileSync(logPath, "utf-8");
      const trimmed = raw.trim();
      if (!trimmed) return null;
      const tail = trimmed.length > maxBytes ? trimmed.slice(-maxBytes) : trimmed;
      return redactSecrets(tail);
    } catch {
      return null;
    }
  }

  private buildHealthSnapshot() {
    const allNodes = this.orchestrator.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online");
    return {
      ok: true as const,
      version: this.hubVersion,
      pid: process.pid,
      uptimeMs: Math.max(0, Date.now() - this.startedAt),
      timestamp: Date.now(),
      profile: this.profileName,
      nodes: {
        total: allNodes.length,
        online: onlineNodes.length,
        onlineIds: onlineNodes.map((n) => n.id),
      },
    };
  }

  private buildLifecycleStatusPayload(operationId?: string, limit = 20) {
    const health = this.buildHealthSnapshot();
    if (operationId?.trim()) {
      const id = operationId.trim();
      const report = this.orchestrator.getPendingLifecycleReport(id);
      const statusFile = this.readLifecycleStatusFile(id);
      if (!report && !statusFile) return null;
      return {
        ok: true,
        profile: this.profileName,
        currentVersion: this.hubVersion,
        nodes: health.nodes,
        operation: report,
        statusFile,
      };
    }

    const reports = this.orchestrator.listPendingLifecycleReports({ limit });
    const diskFiles = this.listLifecycleStatusFilesOnDisk(limit);
    const diskById = new Map(diskFiles.map((f) => [f.operationId, f]));
    const seenIds = new Set<string>();
    const operations: Array<{
      operationId: string;
      report: PendingLifecycleReportRecord | null;
      statusFile: LifecycleStatusFile | null;
    }> = [];

    for (const report of reports) {
      seenIds.add(report.id);
      operations.push({
        operationId: report.id,
        report,
        statusFile: diskById.get(report.id) ?? this.readLifecycleStatusFile(report.id),
      });
    }
    for (const statusFile of diskFiles) {
      if (seenIds.has(statusFile.operationId)) continue;
      operations.push({
        operationId: statusFile.operationId,
        report: null,
        statusFile,
      });
    }

    return {
      ok: true,
      profile: this.profileName,
      currentVersion: this.hubVersion,
      nodes: health.nodes,
      operations: operations.slice(0, limit),
    };
  }

  private async launchLifecycleOperation(params: {
    action: LifecycleAction;
    profile?: string;
    target: LifecycleTarget;
    fromRelease?: string;
    fromLocal?: string;
    releaseBaseUrl?: string;
    installDir?: string;
    healthTimeoutSec: number;
    noRollback: boolean;
    detached: boolean;
    reportSessionId?: string | null;
    reportBotId?: string | null;
  }) {
    if (!this.lifecycleLauncher) {
      throw new GuardrailError(
        "LIFECYCLE_LAUNCHER_UNAVAILABLE",
        "Detached lifecycle runner is not configured on this Hub instance; start Hub via `nous hub start` or `nous all-in-one`.",
      );
    }

    const operationId = `lcr_${randomUUID()}`;
    const profile = params.profile?.trim() || this.profileName;
    const sourceKind: LifecycleSourceKind =
      params.action === "restart"
        ? "restart_only"
        : params.fromRelease
          ? "release"
          : "local_dist";
    const targetRef =
      params.action === "restart"
        ? this.hubVersion
        : (params.fromRelease?.trim() || params.fromLocal?.trim() || this.hubVersion);

    let originBotId = params.reportBotId?.trim() || null;
    const originSessionId = params.reportSessionId?.trim() || null;
    if (originSessionId && !originBotId) {
      originBotId = this.orchestrator.getSession(originSessionId)?.botId ?? null;
    }

    // Persist durable report BEFORE spawning runner so pre-upgrade SQLite `.backup()` includes it!
    this.orchestrator.createPendingLifecycleReport({
      id: operationId,
      action: params.action,
      profile,
      sourceKind,
      fromVersion: this.hubVersion,
      targetRef,
      originSessionId,
      originBotId,
      status: "pending",
    });

    try {
      const launched = await this.lifecycleLauncher({
        operationId,
        action: params.action,
        profile,
        target: params.target,
        sourceKind,
        fromVersion: this.hubVersion,
        targetRef,
        ...(params.fromRelease ? { fromRelease: params.fromRelease } : {}),
        ...(params.fromLocal ? { fromLocal: params.fromLocal } : {}),
        ...(params.releaseBaseUrl ? { releaseBaseUrl: params.releaseBaseUrl } : {}),
        ...(params.installDir ? { installDir: params.installDir } : {}),
        healthTimeoutSec: params.healthTimeoutSec,
        noRollback: params.noRollback,
        detached: params.detached,
        reportSessionId: originSessionId,
        reportBotId: originBotId,
        hubBaseUrl: this.localHealthBaseUrl,
      });

      if (launched.logPath) {
        this.orchestrator.updatePendingLifecycleReport(operationId, {
          logPath: launched.logPath,
        });
      }

      return {
        ok: true as const,
        mode: "async_handoff" as const,
        operationId,
        action: params.action,
        profile,
        target: params.target,
        sourceKind,
        fromVersion: this.hubVersion,
        targetRef,
        status: "pending" as const,
        detached: launched.detached,
        ...(launched.runnerPid !== undefined ? { runnerPid: launched.runnerPid } : {}),
        ...(launched.strategy ? { strategy: launched.strategy } : {}),
        ...(launched.logPath ? { logPath: launched.logPath } : {}),
        ...(launched.statusPath ? { statusPath: launched.statusPath } : {}),
        ...(launched.unitName ? { unitName: launched.unitName } : {}),
        ...(launched.taskName ? { taskName: launched.taskName } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.orchestrator.updatePendingLifecycleReport(operationId, {
        status: "failed",
        summaryMd: `Failed to spawn detached lifecycle runner: ${redactSecrets(msg)}`,
        completedAt: Date.now(),
      });
      throw err;
    }
  }

  private resolveResumeTargetSession(originSessionId: string): SessionRecord | null {
    const visited = new Set<string>();
    let cursor = this.orchestrator.getSession(originSessionId);
    while (cursor && cursor.status === "closed" && cursor.rolledOverTo && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      cursor = this.orchestrator.getSession(cursor.rolledOverTo);
    }
    if (!cursor || cursor.status === "closed") return null;
    return cursor;
  }

  private buildLifecycleResumePrompt(
    report: PendingLifecycleReportRecord,
    statusFile: LifecycleStatusFile | null,
  ): string {
    const allNodes = this.orchestrator.listNodes();
    const onlineNodes = allNodes.filter((n) => n.status === "online");
    const nodeSummary =
      allNodes.length === 0
        ? "No nodes registered yet."
        : allNodes
            .map(
              (n) =>
                `- ${n.id} (${n.platform}/${n.arch}): ${n.status}${n.agentVersion ? ` v${n.agentVersion}` : ""}`,
            )
            .join("\n");

    const rollbackLine =
      report.status === "rolled_back"
        ? `ROLLED_BACK (anti-brick watchdog restored previous version ${this.hubVersion}${statusFile?.rollbackReason ? `; reason: ${redactSecrets(statusFile.rollbackReason)}` : ""})`
        : statusFile?.rolledBack
          ? `ROLLBACK_ATTEMPTED (verified=${String(statusFile.rollbackVerified ?? false)})`
          : "none";

    const lines: string[] = [
      `[LIFECYCLE_REPORT operationId=${report.id} action=${report.action} status=${report.status}]`,
      `Profile: ${report.profile}`,
      `Version transition: ${report.fromVersion} -> ${this.hubVersion} (targetRef=${report.targetRef}, sourceKind=${report.sourceKind})`,
      `Rollback status: ${rollbackLine}`,
      `Online nodes (${onlineNodes.length}/${allNodes.length}):`,
      nodeSummary,
    ];

    if (report.summaryMd?.trim()) {
      lines.push("", "Lifecycle summary:", redactSecrets(report.summaryMd.trim()));
    }

    const logExcerpt = this.readBoundedLogExcerpt(report.logPath ?? statusFile?.logPath);
    if (logExcerpt) {
      lines.push("", `Log excerpt (${report.logPath ?? statusFile?.logPath}):`, "```text", logExcerpt, "```");
    }

    lines.push(
      "",
      "Verify the running version, node status, and lifecycle outcome above, then report the verified result to the owner.",
    );
    return lines.join("\n");
  }

  /**
   * Scans unconsumed `pending_lifecycle_reports` after Hub startup (reconciling in-flight `pending`
   * records against current running version + detached runner status JSON), atomically marks
   * `consumed_at = now` before dispatch, and resumes `origin_session_id` with full diagnostics.
   */
  public async reconcileAndConsumePendingLifecycleReports(): Promise<{
    processed: number;
    resumedSessionIds: string[];
    deferredIds: string[];
  }> {
    if (this.lifecycleReconcileInFlight) {
      return { processed: 0, resumedSessionIds: [], deferredIds: [] };
    }
    this.lifecycleReconcileInFlight = true;
    let processed = 0;
    const resumedSessionIds: string[] = [];
    const deferredIds: string[] = [];

    try {
      const unconsumed = this.orchestrator.listUnconsumedLifecycleReports(50);
      for (const report of unconsumed) {
        const statusFile = this.readLifecycleStatusFile(report.id);
        let reconcileStatus: LifecycleTerminalReportStatus | undefined;
        let summaryMd: string | null | undefined = report.summaryMd;
        let logPath: string | null | undefined = report.logPath ?? statusFile?.logPath ?? null;
        let completedAt: number | null | undefined = report.completedAt;

        if (report.status === "pending") {
          if (
            statusFile &&
            (statusFile.phase === "succeeded" ||
              statusFile.phase === "rolled_back" ||
              statusFile.phase === "failed")
          ) {
            reconcileStatus = statusFile.phase;
            summaryMd = statusFile.summaryMd ?? report.summaryMd;
            completedAt = statusFile.completedAt ?? Date.now();
          } else if (
            statusFile &&
            this.isPidAlive(statusFile.runnerPid) &&
            Date.now() - statusFile.updatedAt < 600_000
          ) {
            // Detached runner is still verifying health or rolling back — defer cleanly
            deferredIds.push(report.id);
            continue;
          } else {
            // Runner has exited or no live status file; reconcile against running Hub version
            if (statusFile?.rolledBack) {
              reconcileStatus = "rolled_back";
              summaryMd =
                statusFile.summaryMd ??
                `Reconciled on Hub startup: rollback recorded (${statusFile.rollbackReason ?? "health failure"}), running ${this.hubVersion}.`;
            } else if (report.action === "restart") {
              reconcileStatus = "succeeded";
              summaryMd = `Reconciled on Hub startup: restart completed, Hub healthy on ${this.hubVersion}.`;
            } else {
              const curNorm = this.hubVersion.replace(/^v/i, "");
              const fromNorm = report.fromVersion.replace(/^v/i, "");
              const targetNorm = report.targetRef.replace(/^v/i, "");
              if (curNorm === targetNorm || curNorm !== fromNorm) {
                reconcileStatus = "succeeded";
                summaryMd = `Reconciled on Hub startup: version transitioned ${report.fromVersion} -> ${this.hubVersion}.`;
              } else {
                reconcileStatus = "failed";
                summaryMd = `Reconciled on Hub startup: detached runner exited and Hub remains on ${this.hubVersion} (expected ${report.targetRef}).`;
              }
            }
            completedAt = Date.now();
          }
        } else if (statusFile?.summaryMd && !summaryMd) {
          summaryMd = statusFile.summaryMd;
        }

        // Atomic mark consumed_at = now BEFORE dispatching resume turn (exact-once guarantee!)
        const claimed = this.orchestrator.claimLifecycleReportForConsumption(report.id, {
          now: Date.now(),
          ...(reconcileStatus ? { reconcileStatus } : {}),
          summaryMd,
          logPath,
          completedAt,
        });
        if (!claimed) continue;
        processed += 1;

        if (!claimed.originSessionId) continue;
        const targetSess = this.resolveResumeTargetSession(claimed.originSessionId);
        if (!targetSess) continue;

        const bot = this.orchestrator.getBot(targetSess.botId);
        const cwd =
          this.sessionLastCwd.get(targetSess.id) ??
          (targetSess.worktreePath?.trim() || undefined) ??
          (bot?.homeDir?.trim() || undefined) ??
          this.defaultCwd ??
          process.cwd();
        const userPrompt = this.buildLifecycleResumePrompt(claimed, statusFile);

        try {
          await this.submitTurnWithBriefRefreshAsync({
            callerId: "hub:lifecycle_resume",
            requestId: `lifecycle_resume_${claimed.id}`,
            sessionId: targetSess.id,
            cwd,
            userPrompt,
            useSandbox: this.defaultUseSandbox,
          });
          resumedSessionIds.push(targetSess.id);
        } catch (err) {
          console.error(
            `[nous hub] Failed to dispatch lifecycle resume turn for ${claimed.id} -> ${targetSess.id}:`,
            err,
          );
        }
      }

      if (deferredIds.length > 0 && this.lifecycleRetryAttempts < 60 && this.server) {
        this.lifecycleRetryAttempts += 1;
        const retryDelayMs = Math.min(2_000, Math.max(100, this.lifecycleResumeDelayMs || 1_000));
        if (this.lifecycleRetryTimer) {
          clearTimeout(this.lifecycleRetryTimer);
        }
        this.lifecycleRetryTimer = setTimeout(() => {
          this.lifecycleRetryTimer = null;
          void this.reconcileAndConsumePendingLifecycleReports().catch(() => undefined);
        }, retryDelayMs);
        this.lifecycleRetryTimer.unref?.();
      }
    } finally {
      this.lifecycleReconcileInFlight = false;
    }

    return { processed, resumedSessionIds, deferredIds };
  }

  // ---------- Parent-Child Async Wakeup & Coalescing ----------

  private resolveActiveParentSession(childSessionId: string): SessionRecord | null {
    const child = this.orchestrator.getSession(childSessionId);
    if (!child || !child.parentSessionId) return null;
    const visited = new Set<string>([childSessionId]);
    let cursor: SessionRecord | null = this.orchestrator.getSession(child.parentSessionId);
    // 1. Walk up past closed rollover predecessors of the child itself (rollover preserves delegationDepth)
    while (
      cursor &&
      !visited.has(cursor.id) &&
      cursor.status === "closed" &&
      cursor.botId === child.botId &&
      cursor.delegationDepth === child.delegationDepth
    ) {
      visited.add(cursor.id);
      cursor = cursor.parentSessionId ? this.orchestrator.getSession(cursor.parentSessionId) : null;
    }
    if (!cursor) return null;
    // 2. If the delegating parent itself rolled over while children were running, follow its rollover successor
    //    (handles both same-root rollovers via parent_session_id and budget_new_root rollovers via session_rolled_over event)
    while (cursor && cursor.status === "closed" && !visited.has(cursor.id)) {
      visited.add(cursor.id);
      const current: SessionRecord = cursor;
      let successor: SessionRecord | undefined = this.orchestrator
        .listChildSessions(current.id)
        .find(
          (s) =>
            s.id !== childSessionId &&
            s.botId === current.botId &&
            s.delegationDepth === current.delegationDepth,
        );
      if (!successor) {
        const rolloverEvt = [...this.orchestrator.listSessionEvents(current.id, { tail: 20 })]
          .reverse()
          .find((e) => e.kind === "session_rolled_over");
        const successorId =
          rolloverEvt &&
          typeof (rolloverEvt.payload as { successorSessionId?: unknown }).successorSessionId === "string"
            ? (rolloverEvt.payload as { successorSessionId: string }).successorSessionId
            : null;
        if (successorId && !visited.has(successorId)) {
          successor = this.orchestrator.getSession(successorId) ?? undefined;
        }
      }
      if (!successor) break;
      cursor = successor;
    }
    if (!cursor || cursor.status === "closed" || cursor.id === childSessionId) return null;
    return cursor;
  }

  private handleChildSessionTerminalEvent(
    childSessionId: string,
    status: "succeeded" | "failed",
    summaryText: string,
  ): void {
    // [BE-P1-1] Match both 'open' and already-'flushed' batches so post-error wait_all_or_error
    // siblings still record into completed_sessions and coalesce into one final completion wakeup.
    const batch = this.orchestrator.findBatchForChild(childSessionId);

    const resolveParent = (): SessionRecord | null => {
      const direct = this.resolveActiveParentSession(childSessionId);
      if (direct) return direct;
      if (batch) {
        const batchParent = this.orchestrator.getSession(batch.parentSessionId);
        if (batchParent && batchParent.status !== "closed" && batchParent.id !== childSessionId) {
          return batchParent;
        }
      }
      return null;
    };

    // Filter silent NO_REPLY sentinel so silent child turns never trigger noisy parent wakeups
    // (if part of a batch, still advance batch completion so peer reports are not deadlocked)
    if (status === "succeeded" && isSilentNoReply(summaryText)) {
      if (batch) {
        const { shouldWakeParent } = this.orchestrator.recordBatchChildCompletion(
          batch.id,
          childSessionId,
          status,
        );
        if (shouldWakeParent) {
          const parent = resolveParent();
          if (parent) {
            this.flushQueuedChildReportsIfIdle(parent.id);
          }
        }
      }
      return;
    }

    const parent = resolveParent();
    if (!parent) return;

    const child = this.orchestrator.getSession(childSessionId);
    const childBot = child ? this.orchestrator.getBot(child.botId) : null;
    const botName = childBot?.name ?? child?.botId ?? "child-bot";

    this.orchestrator.enqueuePendingChildReport({
      parentSessionId: parent.id,
      childSessionId,
      botName,
      status,
      summaryText: summaryText.trim().slice(0, 4000) || `(${status})`,
      batchId: batch?.id ?? null,
    });

    if (batch) {
      const { shouldWakeParent } = this.orchestrator.recordBatchChildCompletion(
        batch.id,
        childSessionId,
        status,
      );
      if (!shouldWakeParent) {
        return;
      }
    }

    this.flushQueuedChildReportsIfIdle(parent.id);
  }

  private recordChildWakeupError(
    parentSessionId: string,
    reports: Array<{ id: string }>,
    err: unknown,
  ): void {
    const reportIds = reports.map((r) => r.id);
    const code =
      err instanceof GuardrailError
        ? err.code
        : err instanceof Error && err.name
          ? err.name
          : "CHILD_WAKEUP_FAILED";
    const errMsg = err instanceof Error ? err.message : String(err);
    const message = `Failed to wake session with ${reports.length} queued child report(s): ${errMsg}`;

    // Suppress back-to-back duplicate error records for the exact same failure (e.g. dual checkpoint unlock hooks)
    const latestEvt = this.orchestrator.listSessionEvents(parentSessionId, { tail: 1 })[0];
    const latestPayload = latestEvt?.payload as
      | { source?: string; code?: string; reportIds?: unknown }
      | undefined;
    const isRecentDuplicate =
      latestEvt?.kind === "error" &&
      Date.now() - latestEvt.createdAt < 1_000 &&
      latestPayload?.source === "child_wakeup" &&
      latestPayload?.code === code &&
      Array.isArray(latestPayload.reportIds) &&
      latestPayload.reportIds.length === reportIds.length &&
      latestPayload.reportIds.every((id, idx) => id === reportIds[idx]);

    if (!isRecentDuplicate) {
      this.orchestrator.recordSessionErrorEvent(parentSessionId, {
        code,
        message,
        retryable: code === "ROOT_TOKEN_BUDGET_EXCEEDED",
        meta: {
          source: "child_wakeup",
          pendingReportCount: reports.length,
          reportIds,
        },
      });
    }
  }

  private flushQueuedChildReportsIfIdle(parentSessionId: string): void {
    if (this.childReportFlushInFlight.has(parentSessionId)) return;
    const parent = this.orchestrator.getSession(parentSessionId);
    if (!parent || parent.status !== "idle") return;

    // [BE-P0-1] Non-destructive peek BEFORE submitTurn so budget/session failures NEVER lose child reports
    const reports = this.orchestrator.peekPendingChildReports(parent.id, { readyOnly: true });
    if (reports.length === 0) return;

    const parentBot = this.orchestrator.getBot(parent.botId);
    const blocks = reports.map(
      (r) =>
        `[CHILD_REPORT from ${r.botName} (session=${r.childSessionId}, status=${r.status})]\n${r.summaryText}`,
    );
    const combinedPrompt = blocks.join("\n\n");
    // Never check remote parentBot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
    const cwd =
      this.sessionLastCwd.get(parent.id) ??
      (parent.worktreePath?.trim() || undefined) ??
      (parentBot?.homeDir?.trim() || undefined) ??
      this.defaultCwd ??
      process.cwd();
    const reportIds = reports.map((r) => r.id);

    const submitParams = {
      callerId: "hub:child_wakeup",
      requestId: `wake_${parent.id}_${reports[0]!.id}_${reports[reports.length - 1]!.id}_${reports.length}`,
      sessionId: parent.id,
      userPrompt: combinedPrompt,
      cwd,
      useSandbox: this.defaultUseSandbox,
      eventKind: "child_report" as const,
      eventMeta: {
        reports: reports.map((r) => ({
          childSessionId: r.childSessionId,
          botName: r.botName,
          status: r.status,
          summaryText: r.summaryText,
          ...(r.batchId ? { batchId: r.batchId } : {}),
        })),
      },
    };

    const needsAsyncBrief =
      this.hasContinuityBriefGenerator &&
      this.orchestrator.assessRollover(parent.id).level === "hard_rollover";
    if (needsAsyncBrief) {
      this.childReportFlushInFlight.add(parent.id);
      void this.submitTurnWithBriefRefreshAsync(submitParams)
        .then(() => {
          this.orchestrator.markPendingChildReportsConsumed(reportIds);
        })
        .catch((err) => {
          this.recordChildWakeupError(parent.id, reports, err);
        })
        .finally(() => {
          this.childReportFlushInFlight.delete(parent.id);
        });
      return;
    }

    try {
      this.submitTurnWithBriefRefresh(submitParams);
      // Mark reports consumed ONLY AFTER submitTurn succeeds
      this.orchestrator.markPendingChildReportsConsumed(reportIds);
    } catch (err) {
      // Leave pending_child_reports UNCONSUMED and record a visible error event + channel notification
      this.recordChildWakeupError(parent.id, reports, err);
    }
  }

  // ---------- Durable Event Listeners (Channel Reply + Approval Push + Friction Distillation + Child Wakeup) ----------

  private wireDurableEventListeners(): () => void {
    return this.eventBus.onDurable((evt) => {
      if (evt.kind === "approval_req") {
        const req = evt.payload as ApprovalRequest;
        const bindings = this.orchestrator.listChannelBindingsBySession(evt.sessionId);
        for (const b of bindings) {
          if (!this.channels.getAdapter(b.channelId)) continue;
          const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
          const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
          const channelMeta = this.extractBindingChannelMeta(b.meta);
          const card = enrichApprovalCardMarkdown(buildApprovalCard(convKey, req, threadKey), req);
          this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
            ...card,
            ...(channelMeta ? { channelMeta } : {}),
          });
        }
        return;
      }

      // [BE-P0-3] Worktree-bound coordinator sessions transition checkpointing -> idle on `checkpoint`
      if (evt.kind === "checkpoint") {
        if (!this.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
          this.flushQueuedChildReportsIfIdle(evt.sessionId);
        }
        return;
      }

      // [BE-P0-3] Also wake queued child reports if permanent checkpoint failure/recovery unlocked the session
      if (evt.kind === "job_state") {
        const payload = evt.payload as { reason?: string; state?: string };
        if (payload.reason === "checkpoint_failed_unlocked") {
          if (!this.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
            this.flushQueuedChildReportsIfIdle(evt.sessionId);
          }
        }
        return;
      }

      if (evt.kind === "session_rolled_over") {
        this.cleanupDeletedSessionMemory(evt.sessionId);
        return;
      }

      if (evt.kind === "cancelled") {
        this.reclaimSessionBrowserLeases(evt.sessionId);
        if (this.cleanupSessionTakeoverRuntimeState(evt.sessionId, { unpauseOnNode: false })) {
          this.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
            reason: "session_cancelled",
            sessionId: evt.sessionId,
          });
        }
        return;
      }

      if (evt.kind === "assistant_final") {
        const payload = evt.payload as { finalText?: string };
        const finalText = payload.finalText ?? "";
        const bindings = this.orchestrator.listChannelBindingsBySession(evt.sessionId);

        // 1. Deliver final assistant reply back to bound IM channels (STRICT NO_REPLY sentinel filter!)
        if (finalText.trim() && !isSilentNoReply(finalText)) {
          for (const b of bindings) {
            if (!this.channels.getAdapter(b.channelId)) continue;
            const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
            const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
            const channelMeta = this.extractBindingChannelMeta(b.meta);
            this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
              conversationKey: convKey,
              threadKey,
              markdown: finalText,
              ...(channelMeta ? { channelMeta } : {}),
            });
          }
        }

        // 2. Meta-Evolution Friction Distillation (strictly explicit `## Friction` H2 + dedup; blocked for L0!)
        const effPerm = this.orchestrator.getSessionEffectivePermission(evt.sessionId);
        if (effPerm !== "L0" && hasExplicitFrictionHeading(finalText)) {
          const frictions = extractFrictionEntries(finalText, evt.sessionId);
          const target = this.resolveSessionBotTarget(evt.sessionId);
          const existingSkills = this.knowledge.listSkillIndex(target);
          const pendingDrafts = this.orchestrator.listSkillDrafts("proposed");
          for (const entry of frictions) {
            const match = findSimilarSkillOrDraft(entry, existingSkills, pendingDrafts);
            if (match?.kind === "pending_draft") {
              continue; // Avoid duplicate draft spam
            }
            const proposal = distillSkillDraftFromFriction(entry, {
              updateSkillName: match?.kind === "existing_skill" ? match.name : undefined,
            });
            const draft = this.orchestrator.createSkillDraft(proposal);
            pendingDrafts.push(draft);
            this.pushDraftCardToBoundChannels(evt.sessionId, draft);
          }
        }

        // 3. Browser Takeover async handoff: flush any takeover resolved while turn was finishing,
        //    otherwise transition session cleanly into existing `paused` status if takeover is open.
        if (this.handleSessionBecameIdleForTakeovers(evt.sessionId)) {
          return;
        }

        // 4. Parent-child async wakeup + drain any child reports queued while this session was running
        this.handleChildSessionTerminalEvent(evt.sessionId, "succeeded", finalText);
        this.flushQueuedChildReportsIfIdle(evt.sessionId);
        return;
      }

      if (evt.kind === "error") {
        const payload = evt.payload as { message?: string; code?: string; source?: string };
        const msg = payload.message ?? payload.code ?? "Turn failed";
        const bindings = this.orchestrator.listChannelBindingsBySession(evt.sessionId);
        for (const b of bindings) {
          if (!this.channels.getAdapter(b.channelId)) continue;
          const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
          const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
          const channelMeta = this.extractBindingChannelMeta(b.meta);
          this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
            conversationKey: convKey,
            threadKey,
            markdown: `⚠️ Turn failed: ${msg}`,
            ...(channelMeta ? { channelMeta } : {}),
          });
        }
        // [BE-P0-1] CRITICAL RECURSION GUARD: never re-trigger child wakeup from a child_wakeup or budget error!
        if (payload.source !== "child_wakeup") {
          this.handleChildSessionTerminalEvent(evt.sessionId, "failed", msg);
        }
        if (payload.source !== "child_wakeup" && payload.code !== "ROOT_TOKEN_BUDGET_EXCEEDED") {
          this.flushQueuedChildReportsIfIdle(evt.sessionId);
        }
      }
    });
  }

  private pushDraftCardToBoundChannels(sessionId: string, draft: SkillDraft): void {
    const sess = this.orchestrator.getSession(sessionId);
    const generation = sess?.generation ?? 1;
    const bindings = this.orchestrator.listChannelBindingsBySession(sessionId);
    for (const b of bindings) {
      if (!this.channels.getAdapter(b.channelId)) continue;
      const convKey = String(b.meta.conversationKey ?? b.externalKey.split("::")[0] ?? b.externalKey);
      const threadKey = typeof b.meta.threadKey === "string" ? b.meta.threadKey : undefined;
      const channelMeta = this.extractBindingChannelMeta(b.meta);
      const card = buildSkillDraftCard(convKey, draft, threadKey);
      this.orchestrator.enqueueChannelOutbound(sessionId, b.channelId, generation, {
        ...card,
        ...(channelMeta ? { channelMeta } : {}),
      });
    }
  }

  private async executeCronJob(
    job: CronJob,
    now: Date,
    opts?: { manual?: boolean },
  ): Promise<{ sessionId?: string; runId?: string; compacted?: number }> {
    if (job.kind === "compaction") {
      const compacted = this.orchestrator.compactColdToolResults(30 * 24 * 60 * 60 * 1000, now.getTime());
      return { compacted };
    }
    if (job.kind === "turn" && job.prompt) {
      const isOnce = job.scheduleMode === "once";
      let sessionId: string | undefined;
      let cwd = job.cwd;

      if (job.sessionId) {
        const existing = this.orchestrator.getSession(job.sessionId);
        if (existing && existing.status !== "closed" && existing.rolledOverTo === null) {
          sessionId = existing.id;
          const bot = this.orchestrator.getBot(existing.botId);
          cwd =
            cwd ??
            this.sessionLastCwd.get(existing.id) ??
            existing.worktreePath ??
            bot?.homeDir;
        }
      }

      if (!sessionId) {
        const bot =
          (job.botId ? this.orchestrator.getBot(job.botId) : null) ??
          this.orchestrator.listBots()[0];
        if (!bot) return {};
        const created = this.orchestrator.createSession({
          botId: bot.id,
          entityKey: `${isOnce ? "wakeup" : "cron"}:${job.id}`,
          title: isOnce ? `定时唤醒 · ${job.name}` : `定时任务 · ${job.name}`,
          source: "cron",
        });
        sessionId = created.id;
        cwd = cwd ?? bot.homeDir;
      }

      const userPrompt = isOnce
        ? `[SCHEDULED_WAKEUP id=${job.id} title=${JSON.stringify(job.name)} scheduledAt=${
            job.runAt ? new Date(job.runAt).toISOString() : now.toISOString()
          } firedAt=${now.toISOString()}]\n${job.prompt}`
        : job.prompt;

      const receipt = await this.submitTurnWithBriefRefreshAsync({
        callerId: `cron:${job.id}`,
        cronJobId: job.id,
        requestId: opts?.manual
          ? `${job.id}_manual_${randomUUID().slice(0, 8)}`
          : isOnce
            ? `${job.id}_once_${job.runAt ?? now.getTime()}`
            : `${job.id}_${Math.floor(now.getTime() / 60_000)}`,
        sessionId,
        cwd: cwd ?? this.defaultCwd ?? process.cwd(),
        userPrompt,
        useSandbox: this.defaultUseSandbox,
      });
      return { sessionId: receipt.sessionId, runId: receipt.runId };
    }
    return {};
  }

  // ---------- Outbox Handlers ----------

  private registerOutboxHandlers(): void {
    this.outbox.register("node.run_turn", async (effect) => {
      const payload = { ...(effect.payload as Record<string, unknown>) };
      const sess = this.orchestrator.getSession(effect.sessionId);
      const bot = sess ? this.orchestrator.getBot(sess.botId) : null;

      // Merge static MCP servers (Hub profile -> Bot -> Turn) and always inject Hub's protected `nous-hub` MCP endpoint
      const byName = new Map<string, McpServerConfig>();
      const addStaticMcp = (list: McpServerConfig[]) => {
        for (const srv of list) {
          if (srv.name === "nous-hub") continue;
          byName.set(srv.name, srv);
        }
      };
      addStaticMcp(this.staticMcpServers);
      if (bot?.mcpServers?.length) {
        addStaticMcp(bot.mcpServers);
      }
      const turnMcp = Array.isArray(payload.mcpServers)
        ? (payload.mcpServers as McpServerConfig[])
        : [];
      addStaticMcp(turnMcp);

      const mergedMcp = [...byName.values()];
      if (this.boundPort > 0 || this.configuredPublicBaseUrl) {
        mergedMcp.push(this.buildSessionMcpConfig(effect.sessionId));
      }
      if (mergedMcp.length > 0) {
        payload.mcpServers = mergedMcp;
      }

      // Ensure Hub + any HTTP MCP server hostnames are present in allowedDomains
      const existingDomains = Array.isArray(payload.allowedDomains)
        ? [...(payload.allowedDomains as string[])]
        : [];
      const addAllowedHost = (urlStr: string) => {
        try {
          const hostname = new URL(urlStr).hostname;
          if (hostname && !isWildcardBindHost(hostname) && !existingDomains.includes(hostname)) {
            existingDomains.push(hostname);
          }
        } catch {
          // Ignore malformed URLs
        }
      };
      if (this.boundPort > 0 || this.configuredPublicBaseUrl) {
        addAllowedHost(this.baseUrl);
      }
      for (const srv of mergedMcp) {
        if (srv.type === "http") {
          addAllowedHost(srv.url);
        }
      }
      if (existingDomains.length > 0) {
        payload.allowedDomains = existingDomains;
      }

      // Refresh signed downloadUrls on any stored artifacts that lacked a reachable URL at submission time
      if (Array.isArray(payload.artifacts) && payload.artifacts.length > 0) {
        payload.artifacts = this.resolveTurnArtifacts(payload.artifacts, undefined, {
          skipUnknown: true,
        });
      }

      if (!payload.systemPrompt) {
        const target = this.botKnowledgeTarget(bot);
        const compiled = this.knowledge.compileTurnContext(target);
        if (compiled.warnings.length > 0) {
          console.warn(
            `[nous hub] Turn context warnings for session ${effect.sessionId}: ${compiled.warnings.join("; ")}`,
          );
        }
        const workstreamSection = sess ? this.buildActiveWorkstreamContext(sess) : "";
        payload.systemPrompt = workstreamSection
          ? `${compiled.systemPromptSection}\n\n${workstreamSection}`
          : compiled.systemPromptSection;
      }
      // Track Workstream briefMd hash even if turn was submitted directly via orchestrator.submitTurn,
      // and attach incremental systemContextUpdate on Turn 2+ if briefMd changed since previous turn.
      if (sess?.workstreamId) {
        const existingUpdate =
          typeof payload.systemContextUpdate === "string" && payload.systemContextUpdate.trim()
            ? payload.systemContextUpdate
            : undefined;
        const isWarmFollowup = Boolean(payload.nativeSessionRef) || sess.turnCount >= 2;
        const refresh = this.computeWorkstreamBriefRefresh(sess, existingUpdate, {
          isWarmFollowup,
        });
        if (refresh.systemContextUpdate) {
          payload.systemContextUpdate = refresh.systemContextUpdate;
        }
        if (refresh.briefHash) {
          this.sessionBriefHashes.set(sess.id, refresh.briefHash);
        }
      }
      if (typeof payload.cwd === "string" && payload.cwd) {
        this.sessionLastCwd.set(effect.sessionId, payload.cwd);
      }

      await this.callNodeRpc(effect.target, "session.run_turn", payload, {
        priority: "normal",
        timeoutMs: 15_000,
      });
      // Long-running turn completes when Node sends `session.event` with `done`/`error`
      return { keepInflight: true };
    });

    this.outbox.register("node.cancel", async (effect) => {
      // [BE-P1-2 / BE-NEW-P1-4] Throw NodeNotConnectedError with >=300s control-lane retry budget
      if (!this.isNodeConnected(effect.target)) {
        throw new NodeNotConnectedError(
          effect.target,
          CONTROL_OUTBOX_MAX_ATTEMPTS,
          OUTBOX_MAX_BACKOFF_MS,
        );
      }
      try {
        await this.callNodeRpc(effect.target, "session.cancel", effect.payload, {
          priority: "control",
          timeoutMs: 10_000,
        });
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          throw new NodeNotConnectedError(
            effect.target,
            CONTROL_OUTBOX_MAX_ATTEMPTS,
            OUTBOX_MAX_BACKOFF_MS,
          );
        }
        throw err;
      }
      return {};
    });

    this.outbox.register("policy.approval_resolve", async (effect) => {
      // [BE-P1-2 / BE-NEW-P1-4] Throw NodeNotConnectedError with >=300s control-lane retry budget
      if (!this.isNodeConnected(effect.target)) {
        throw new NodeNotConnectedError(
          effect.target,
          CONTROL_OUTBOX_MAX_ATTEMPTS,
          OUTBOX_MAX_BACKOFF_MS,
        );
      }
      try {
        await this.callNodeRpc(effect.target, "policy.approval_resolve", effect.payload, {
          priority: "control",
          timeoutMs: 10_000,
        });
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          throw new NodeNotConnectedError(
            effect.target,
            CONTROL_OUTBOX_MAX_ATTEMPTS,
            OUTBOX_MAX_BACKOFF_MS,
          );
        }
        throw err;
      }
      return {};
    });

    this.outbox.register("git.checkpoint", async (effect) => {
      const payload = effect.payload as {
        sessionId: string;
        runId: string;
        worktreePath: string;
        turnIndex: number;
      };
      const cp = await this.callNodeRpc<{
        refName: string;
        commitOid: string;
        prevRefName?: string;
        filesChanged?: number;
        additions?: number;
        deletions?: number;
        skippedUnchanged?: boolean;
      }>(
        effect.target,
        "worktree.checkpoint",
        {
          sessionId: payload.sessionId,
          worktreePath: payload.worktreePath,
          turnIndex: payload.turnIndex,
        },
        { priority: "normal", timeoutMs: 30_000 },
      );

      this.orchestrator.ingestTurnEvent({
        sessionId: payload.sessionId,
        runId: payload.runId,
        generation: effect.generation,
        event: {
          type: "checkpoint",
          turnIndex: payload.turnIndex,
          refName: cp.refName,
          commitOid: cp.commitOid,
          ...(cp.prevRefName ? { prevRefName: cp.prevRefName } : {}),
          ...(typeof cp.filesChanged === "number" ? { filesChanged: cp.filesChanged } : {}),
          ...(typeof cp.additions === "number" ? { additions: cp.additions } : {}),
          ...(typeof cp.deletions === "number" ? { deletions: cp.deletions } : {}),
          ...(typeof cp.skippedUnchanged === "boolean" ? { skippedUnchanged: cp.skippedUnchanged } : {}),
        },
      });
      return {};
    });

    this.outbox.register("channel.send", async (effect) => {
      if (!this.channels.getAdapter(effect.target)) {
        return {};
      }
      await this.channels.send(effect.target, effect.payload as OutboundResponse);
      return {};
    });
  }

  // ---------- WS Node Protocol ----------

  private handleNodeSocket(
    ws: WebSocket,
    upgradeAuthHeader?: string,
    transportInfo: NodeTransportSecurityInfo = { isSecureTransport: false },
  ): void {
    const nonce = createChallengeNonce();
    let authedNodeId: string | null = null;
    const upgradeBearer = extractBearerToken(upgradeAuthHeader);

    ws.send(
      JSON.stringify({
        jsonrpc: "2.0",
        priority: "control",
        method: "node.challenge",
        params: { nonce },
      }),
    );

    ws.on("pong", () => {
      if (!authedNodeId) return;
      const conn = this.nodes.get(authedNodeId);
      if (conn && conn.ws === ws) {
        const now = Date.now();
        conn.missedPongs = 0;
        conn.lastSeenAt = now;
        this.orchestrator.touchNodeHeartbeat(authedNodeId, now);
      }
    });

    ws.on("error", () => {
      // Close event cleans up node registration and pending RPCs
    });

    ws.on("message", (raw) => {
      if (authedNodeId) {
        const activeConn = this.nodes.get(authedNodeId);
        if (activeConn && activeConn.ws === ws) {
          activeConn.lastSeenAt = Date.now();
          activeConn.missedPongs = 0;
        }
      }

      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      // 1. Handle RPC response from Node
      if (typeof msg.id === "string" && !("method" in msg)) {
        const pending = this.pendingRpcs.get(msg.id);
        if (!pending) return;
        this.pendingRpcs.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
          const e = msg.error as {
            code?: number;
            message?: string;
            data?: Record<string, unknown>;
          };
          pending.reject(
            new NodeRpcError(
              e.message ?? "Remote node RPC error",
              typeof e.code === "number" ? e.code : undefined,
              e.data && typeof e.data === "object" && !Array.isArray(e.data) ? e.data : undefined,
            ),
          );
        } else {
          pending.resolve(msg.result);
        }
        return;
      }

      const frameParsed = RpcFrameSchema.safeParse(msg);
      if (!frameParsed.success) return;
      const frame = frameParsed.data;

      // 2. First message must be signed `node.register`
      if (!authedNodeId) {
        if (frame.method !== "node.register") {
          ws.close(4001, "Expected node.register");
          return;
        }
        const reg = NodeRegisterParamsSchema.safeParse(frame.params);
        const pubKey = (frame.params as { publicKey?: string } | undefined)?.publicKey;
        if (!reg.success) {
          ws.close(4002, "Invalid node.register payload");
          return;
        }

        const existingNode = this.orchestrator.getNode(reg.data.nodeId);
        const knownPubKey = this.trustedKeys.get(reg.data.nodeId) ?? existingNode?.publicKey;
        let expectedPubKey = knownPubKey;

        if (!knownPubKey) {
          if (!this.allowAutoEnroll) {
            ws.close(4003, "Node auto-enrollment is disabled");
            return;
          }
          if (this.requireNodeEnrollToken) {
            const providedEnrollToken = reg.data.enrollToken ?? upgradeBearer ?? undefined;
            if (!this.verifyAndConsumeNodeEnrollToken(providedEnrollToken)) {
              ws.close(4003, "Valid enrollToken required for first-time node registration");
              return;
            }
          }
          expectedPubKey = pubKey;
        }

        if (
          !expectedPubKey ||
          !verifyChallengeSignature(nonce, reg.data.nodeId, reg.data.challengeSignature, expectedPubKey)
        ) {
          ws.close(4003, "Ed25519 authentication failed");
          return;
        }

        authedNodeId = reg.data.nodeId;
        const registeredNode = this.orchestrator.upsertNode({
          id: reg.data.nodeId,
          name: reg.data.name,
          platform: reg.data.platform,
          arch: reg.data.arch,
          publicKey: expectedPubKey,
          capabilities: reg.data.capabilities,
          allowedRoots: reg.data.allowedRoots,
          status: "online",
          ...(reg.data.agentVersion ? { agentVersion: reg.data.agentVersion } : {}),
        });

        const reconcile = this.orchestrator.reconcileNodeRuns(reg.data.nodeId, reg.data.activeRuns);

        const prevConn = this.nodes.get(authedNodeId);
        if (prevConn && prevConn.ws !== ws) {
          prevConn.ws.close(4000, "Superseded by newer node connection");
        }
        const now = Date.now();
        this.nodes.set(authedNodeId, {
          nodeId: authedNodeId,
          ws,
          ...(transportInfo.remoteAddress ? { remoteAddress: transportInfo.remoteAddress } : {}),
          isSecureTransport: transportInfo.isSecureTransport,
          controlQueue: [],
          normalQueue: [],
          streamQueue: [],
          flushing: false,
          missedPongs: 0,
          lastSeenAt: now,
          lastPingSentAt: now,
        });

        if (frame.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true, reconcile } }));
        }

        // [PR-C-6] Broadcast live node online status & telemetry to UI clients
        this.broadcastNodeStatus(authedNodeId, "online", {
          lastHeartbeat: registeredNode.lastHeartbeat,
          cpuLoadPct: registeredNode.cpuLoadPct ?? null,
          memoryUsedMb: registeredNode.memoryUsedMb ?? null,
          agentVersion: registeredNode.agentVersion ?? null,
        });

        // [BE-P1-2] Actively kill zombie runs on the reconnected node that Hub already cancelled/closed/superseded
        for (const stale of reconcile.staleRunsToCancel) {
          void this.callNodeRpc(
            authedNodeId,
            "session.cancel",
            {
              sessionId: stale.sessionId,
              runId: stale.runId,
              newGeneration: stale.generation,
              reason: "reconcile_stale_run",
            },
            { priority: "control", timeoutMs: 10_000 },
          ).catch(() => undefined);
        }

        // Part B4: Bidirectional reconcile of active browser tab leases reported by reconnecting node
        this.reconcileNodeBrowserLeases(authedNodeId, reg.data.activeBrowserLeases);

        // [PR-A-P2] Revive recently dead-lettered control-lane effects (<=315s, covering NodeAgent 310s approval timeout)
        this.orchestrator.reviveRecentDeadControlEffects(
          authedNodeId,
          DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
          now,
        );

        // Immediately release backoff on queued control-lane outbox effects (node.cancel, policy.approval_resolve) for this node
        this.coreDb.db
          .prepare(
            `UPDATE outbox_effects SET next_retry_at = 0, updated_at = ?
             WHERE target = ? AND lane = 'control' AND status = 'pending'`,
          )
          .run(now, authedNodeId);
        void this.outbox.drainLane("control");

        // [BE-P1-1] Wake any parent delegation batches awaiting children retired to interrupted_unknown
        this.wakeAffectedBatchParents(reconcile.affectedBatchParents);
        return;
      }

      // 3. Authenticated Node notifications
      switch (frame.method) {
        case "node.heartbeat": {
          const hb = NodeHeartbeatParamsSchema.safeParse(frame.params);
          if (hb.success) {
            // Always record Hub-side monotonic wall clock so cross-machine clock skew never expires healthy nodes
            const now = Date.now();
            this.orchestrator.touchNodeHeartbeat(authedNodeId, now, {
              ...(hb.data.cpuLoadPct !== undefined ? { cpuLoadPct: hb.data.cpuLoadPct } : {}),
              ...(hb.data.memoryUsedMb !== undefined ? { memoryUsedMb: hb.data.memoryUsedMb } : {}),
              ...(hb.data.agentVersion !== undefined ? { agentVersion: hb.data.agentVersion } : {}),
            });
            const updatedNode = this.orchestrator.getNode(authedNodeId);
            this.broadcastNodeStatus(authedNodeId, "online", {
              lastHeartbeat: updatedNode?.lastHeartbeat ?? now,
              cpuLoadPct: updatedNode?.cpuLoadPct ?? null,
              memoryUsedMb: updatedNode?.memoryUsedMb ?? null,
              agentVersion: updatedNode?.agentVersion ?? null,
            });
          }
          break;
        }
        case "node.capabilities_update": {
          const parsed = NodeCapabilitiesUpdateParamsSchema.safeParse(frame.params);
          if (parsed.success) {
            this.applyNodeCapabilitiesUpdate(
              authedNodeId,
              parsed.data.capabilities,
              parsed.data.timestamp,
            );
          }
          break;
        }
        case "session.event": {
          const push = SessionEventPushSchema.safeParse(frame.params);
          if (push.success) {
            const ephem = this.ephemeralRunResolvers.get(push.data.runId);
            if (ephem) {
              if (push.data.event.type === "done") {
                clearTimeout(ephem.timer);
                this.ephemeralRunResolvers.delete(push.data.runId);
                ephem.resolve(push.data.event.finalText);
              } else if (push.data.event.type === "error") {
                clearTimeout(ephem.timer);
                this.ephemeralRunResolvers.delete(push.data.runId);
                ephem.reject(new Error(push.data.event.message));
              }
              break;
            }
            const worktreePath = (frame.params as { worktreePath?: string } | undefined)?.worktreePath;
            const enrichedEvent = this.enrichIncomingTurnEvent(push.data.sessionId, push.data.event);
            this.orchestrator.ingestTurnEvent({
              sessionId: push.data.sessionId,
              runId: push.data.runId,
              generation: push.data.generation,
              event: enrichedEvent,
              worktreePath,
            });
          }
          break;
        }
        case "policy.approval_request": {
          const req = ApprovalRequestSchema.safeParse(frame.params);
          if (req.success) {
            this.orchestrator.recordApprovalRequest(sanitizeApprovalRequestForPersistence(req.data));
          }
          break;
        }
        case "browser.stream_frame": {
          const parsedFrame = unwrapStreamFramePayload(frame.params);
          if (parsedFrame) {
            this.deliverToBrowserViewers(
              authedNodeId,
              parsedFrame.profileId,
              parsedFrame.viewerId,
              parsedFrame,
            );
          }
          break;
        }
        case "browser.stream_event": {
          const parsed = BrowserStreamEventRpcSchema.safeParse(frame.params);
          if (parsed.success) {
            const { profileId, event } = parsed.data;
            const targetViewerId = parsed.data.viewerId ?? event.viewerId;
            if (event.type === "stream_ready") {
              // Hub emits the single enriched stream_ready after browser.stream_start resolves
              break;
            }
            if (event.type === "status") {
              const pausedBotCount = this.countFrozenSiblingBots(authedNodeId, profileId);
              if (targetViewerId) {
                const viewer = this.browserViewers.get(targetViewerId);
                if (
                  viewer &&
                  viewer.nodeId === authedNodeId &&
                  viewer.profileId === profileId &&
                  viewer.ws.readyState === viewer.ws.OPEN
                ) {
                  viewer.ws.send(
                    JSON.stringify({
                      ...event,
                      profileId,
                      viewerId: targetViewerId,
                      mode: viewer.mode,
                      interactiveLockedByOther: this.isInteractiveLockedByOther(
                        authedNodeId,
                        profileId,
                        targetViewerId,
                      ),
                      pausedBotCount,
                    }),
                  );
                }
              } else {
                const viewerIds = this.browserViewersByProfile.get(`${authedNodeId}::${profileId}`);
                if (viewerIds) {
                  for (const vid of viewerIds) {
                    const viewer = this.browserViewers.get(vid);
                    if (viewer && viewer.ws.readyState === viewer.ws.OPEN) {
                      viewer.ws.send(
                        JSON.stringify({
                          ...event,
                          profileId,
                          viewerId: vid,
                          mode: viewer.mode,
                          interactiveLockedByOther: this.isInteractiveLockedByOther(
                            authedNodeId,
                            profileId,
                            vid,
                          ),
                          pausedBotCount,
                        }),
                      );
                    }
                  }
                }
              }
              break;
            }
            if (event.type === "tabs") {
              const enrichedTabs = event.tabs.map((tab) => ({
                ...tab,
                paused: Boolean(tab.paused || (tab.leaseId && this.pausedLeases.has(tab.leaseId))),
              }));
              this.deliverToBrowserViewers(authedNodeId, profileId, targetViewerId, {
                ...event,
                profileId,
                ...(targetViewerId ? { viewerId: targetViewerId } : {}),
                tabs: enrichedTabs,
              });
              break;
            }
            this.deliverToBrowserViewers(authedNodeId, profileId, targetViewerId, {
              ...event,
              profileId: event.profileId ?? profileId,
              ...(targetViewerId ? { viewerId: targetViewerId } : {}),
            });
          }
          break;
        }
        case "browser.stream_closed": {
          const p = frame.params as
            | { profileId?: string; viewerId?: string; reason?: string }
            | undefined;
          if (p?.profileId) {
            this.deliverToBrowserViewers(authedNodeId, p.profileId, p.viewerId, {
              type: "stream_closed",
              profileId: p.profileId,
              ...(p.viewerId ? { viewerId: p.viewerId } : {}),
              ...(p.reason ? { reason: p.reason } : {}),
            });
          }
          break;
        }
        case "pty.output": {
          const p = frame.params as { name?: string; data?: string } | undefined;
          if (p?.name && typeof p.data === "string") {
            const key = `${authedNodeId}::${p.name}`;
            const clients = this.ptyClients.get(key);
            if (clients && clients.size > 0) {
              const payload = JSON.stringify({ type: "output", data: p.data });
              for (const clientWs of clients) {
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(payload);
                }
              }
            }
          }
          break;
        }
        case "pty.exit": {
          const p = frame.params as { name?: string; exitCode?: number | null } | undefined;
          if (p?.name) {
            const key = `${authedNodeId}::${p.name}`;
            const clients = this.ptyClients.get(key);
            if (clients && clients.size > 0) {
              const payload = JSON.stringify({ type: "exit", exitCode: p.exitCode ?? null });
              for (const clientWs of clients) {
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(payload);
                }
              }
            }
          }
          break;
        }
        default:
          break;
      }
    });

    ws.on("close", () => {
      if (authedNodeId && this.nodes.get(authedNodeId)?.ws === ws) {
        this.nodes.delete(authedNodeId);
        this.orchestrator.markNodeOffline(authedNodeId);
        this.broadcastNodeStatus(authedNodeId, "offline");
        this.rejectPendingRpcsForNode(authedNodeId, `Node ${authedNodeId} disconnected`);
        this.closeBrowserViewersForNode(authedNodeId, "node_disconnected");
      }
    });
  }

  private handleUiSocket(ws: WebSocket): void {
    this.uiClients.add(ws);
    this.uiClientAlive.set(ws, true);
    ws.on("pong", () => {
      this.uiClientAlive.set(ws, true);
    });
    ws.on("message", (raw) => {
      this.uiClientAlive.set(ws, true);
      try {
        const msg = JSON.parse(raw.toString("utf-8")) as { type?: unknown };
        if (msg.type === "ping" && ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "pong" }));
        }
      } catch {
        // Ignore malformed or non-JSON client frames on /ws/ui
      }
    });
    ws.send(
      JSON.stringify({
        scope: "system",
        event: {
          type: "hello",
          connectedNodes: [...this.nodes.keys()],
          supportsPing: true,
          timestamp: Date.now(),
        },
      }),
    );
    ws.on("close", () => {
      this.uiClients.delete(ws);
    });
    ws.on("error", () => {
      this.uiClients.delete(ws);
    });
  }

  private broadcastUi(payload: { scope: string; event: unknown }): void {
    if (this.uiClients.size === 0) return;
    const isEphemeral = payload.scope === "ephemeral";
    const raw = JSON.stringify(payload);
    for (const ws of this.uiClients) {
      if (ws.readyState !== ws.OPEN) continue;
      if (isEphemeral && ws.bufferedAmount > UI_WS_MAX_BUFFERED_BYTES) {
        // Drop high-frequency ephemeral delta frames under socket backpressure; preserve durable events
        continue;
      }
      ws.send(raw);
    }
  }

  /**
   * Multi-viewer pass-through Browser Takeover WS proxy (`/ws/browser/:nodeId/:profileId`):
   * - Assigns an independent `viewerId` per client (cap 8/profile) so each client owns its own
   *   end-to-end real-`ack` stream without cross-viewer ack starvation.
   * - STRICTLY NEVER fabricates synthetic `ack`! Only forwards `{ type: "ack", seq }` received
   *   from the Web `<canvas>` after `drawImage()` completes.
   * - Enforces `spectate` read-only input guard (`READ_ONLY_SPECTATE`), runtime `set_mode`
   *   upgrades, exclusive `interactiveProfileLocks`, ordered `browser.stream_input` delivery
   *   (zero logging of `insert_text` payloads), and disconnect-during-`stream_start` cleanup.
   */
  private async handleBrowserProxySocket(
    ws: WebSocket,
    nodeId: string,
    profileId: string,
    opts: {
      maxFps: number;
      mode: BrowserStreamMode;
      leaseId?: string;
      takeoverId?: string;
    },
  ): Promise<void> {
    if (!this.isNodeConnected(nodeId)) {
      ws.send(
        JSON.stringify({
          type: "error",
          profileId,
          code: "NODE_OFFLINE",
          message: `Node ${nodeId} is offline`,
        }),
      );
      ws.close(4004, "Node offline");
      return;
    }

    const key = `${nodeId}::${profileId}`;
    let profileViewers = this.browserViewersByProfile.get(key);
    if (profileViewers && profileViewers.size >= MAX_BROWSER_VIEWERS_PER_PROFILE) {
      ws.send(
        JSON.stringify({
          type: "error",
          profileId,
          code: "TOO_MANY_VIEWERS",
          message: `Maximum concurrent browser viewers (${MAX_BROWSER_VIEWERS_PER_PROFILE}) reached for profile "${profileId}"`,
        }),
      );
      ws.close(1013, "Too many viewers");
      return;
    }

    const viewerId = `vw_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const viewer: BrowserViewerEntry = {
      viewerId,
      ws,
      nodeId,
      profileId,
      mode: opts.mode,
      ...(opts.leaseId ? { leaseId: opts.leaseId } : {}),
      ...(opts.takeoverId ? { takeoverId: opts.takeoverId } : {}),
      maxFps: opts.maxFps,
      connectedAt: Date.now(),
    };

    if (!profileViewers) {
      profileViewers = new Set<string>();
      this.browserViewersByProfile.set(key, profileViewers);
    }
    profileViewers.add(viewerId);
    this.browserViewers.set(viewerId, viewer);

    if (viewer.mode === "interactive") {
      this.acquireInteractiveProfileLock({
        viewerId,
        nodeId,
        profileId,
        ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
        ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
      });
    }

    let closed = false;
    let streamStarted = false;
    let streamStopSent = false;

    const stopNodeStreamOnce = () => {
      if (streamStopSent) return;
      streamStopSent = true;
      if (this.isNodeConnected(nodeId)) {
        void this.callNodeRpc(
          nodeId,
          "browser.stream_stop",
          { profileId, viewerId },
          { priority: "control", timeoutMs: 5000 },
        ).catch(() => undefined);
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.browserViewers.delete(viewerId);
      const set = this.browserViewersByProfile.get(key);
      if (set) {
        set.delete(viewerId);
        if (set.size === 0) {
          this.browserViewersByProfile.delete(key);
        }
      }
      this.releaseInteractiveProfileLockByViewer(viewerId, nodeId, profileId);
      if (streamStarted) {
        stopNodeStreamOnce();
      }
    };

    ws.on("message", (raw) => {
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(raw.toString("utf-8"));
      } catch {
        return;
      }

      const parsed = BrowserStreamClientControlSchema.safeParse(rawJson);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;
      if (msg.type === "ack") {
        // Real end-to-end ack from Web <canvas> -> Hub -> NodeAgent -> agent-browser (NEVER fabricated)
        this.sendNodeNotification(
          nodeId,
          "browser.stream_ack",
          { profileId, viewerId, seq: msg.seq },
          "control",
        );
        return;
      }

      if (msg.type === "set_mode") {
        viewer.mode = msg.mode;
        if (msg.leaseId !== undefined) viewer.leaseId = msg.leaseId;
        if (msg.takeoverId !== undefined) viewer.takeoverId = msg.takeoverId;
        if (viewer.mode === "interactive") {
          this.acquireInteractiveProfileLock({
            viewerId,
            nodeId,
            profileId,
            ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
            ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
          });
        } else {
          this.releaseInteractiveProfileLockByViewer(viewerId, nodeId, profileId);
        }
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "status",
              profileId,
              viewerId,
              connected: true,
              screencasting: streamStarted,
              mode: viewer.mode,
              interactiveLockedByOther: this.isInteractiveLockedByOther(nodeId, profileId, viewerId),
              pausedBotCount: this.countFrozenSiblingBots(nodeId, profileId),
            }),
          );
        }
        return;
      }

      // Input event (`input_mouse`, `input_keyboard`, `input_touch`, `insert_text`)
      if (viewer.mode === "spectate") {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "error",
              profileId,
              viewerId,
              code: "READ_ONLY_SPECTATE",
              message: "Stream is in read-only spectate mode",
            }),
          );
        }
        return;
      }

      const activeLock = this.getActiveInteractiveProfileLock(nodeId, profileId);
      if (activeLock && activeLock.viewerId === viewerId) {
        activeLock.lastActiveAt = Date.now();
      } else {
        this.acquireInteractiveProfileLock({
          viewerId,
          nodeId,
          profileId,
          ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
          ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
        });
      }

      // Forward input ordered on control lane — NEVER log `insert_text` or input payload!
      this.sendNodeNotification(
        nodeId,
        "browser.stream_input",
        { profileId, viewerId, event: msg },
        "control",
      );
    });

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      const started = await this.callNodeRpc<{
        profileId?: string;
        viewerId?: string;
        streamPort?: number;
        maxFps?: number;
      }>(
        nodeId,
        "browser.stream_start",
        { profileId, viewerId, maxFps: opts.maxFps },
        { priority: "control", timeoutMs: 25_000 },
      );
      streamStarted = true;
      if (closed || ws.readyState !== ws.OPEN) {
        // Client disconnected while browser.stream_start was in flight -> immediately stop orphaned stream
        stopNodeStreamOnce();
        return;
      }
      const nodeRec = this.orchestrator.getNode(nodeId);
      ws.send(
        JSON.stringify({
          type: "stream_ready",
          profileId: started?.profileId ?? profileId,
          viewerId,
          ...(typeof started?.streamPort === "number" ? { streamPort: started.streamPort } : {}),
          mode: viewer.mode,
          ...(nodeRec?.platform ? { nodePlatform: nodeRec.platform } : {}),
          pausedBotCount: this.countFrozenSiblingBots(nodeId, profileId),
        }),
      );
    } catch (err) {
      if (!closed && ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            profileId,
            viewerId,
            code: "STREAM_START_FAILED",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.close(1011, "Stream start failed");
      }
      cleanup();
    }
  }

  /**
   * Bidirectional interactive PTY WebSocket proxy (`/ws/pty/:nodeId/:name`):
   * streams real terminal bytes (`output`/`exit`) and forwards keyboard input (`input`) & `resize` to the Node.
   */
  private async handlePtyProxySocket(
    ws: WebSocket,
    nodeId: string,
    name: string,
    opts: { cols?: number; rows?: number; cwd?: string; autoStart?: boolean },
  ): Promise<void> {
    if (!this.isNodeConnected(nodeId)) {
      ws.send(JSON.stringify({ type: "error", message: `Node ${nodeId} is offline` }));
      ws.close(4004, "Node offline");
      return;
    }

    const key = `${nodeId}::${name}`;
    let clients = this.ptyClients.get(key);
    if (!clients) {
      clients = new Set<WebSocket>();
      this.ptyClients.set(key, clients);
    }
    clients.add(ws);

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ping") {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "pong" }));
        }
        return;
      }

      if (msg.type === "input" && typeof msg.data === "string") {
        this.sendNodeNotification(nodeId, "pty.input", { name, data: msg.data }, "control");
        return;
      }

      if (
        msg.type === "resize" &&
        typeof msg.cols === "number" &&
        typeof msg.rows === "number" &&
        Number.isFinite(msg.cols) &&
        Number.isFinite(msg.rows)
      ) {
        this.sendNodeNotification(
          nodeId,
          "pty.resize",
          { name, cols: Math.trunc(msg.cols), rows: Math.trunc(msg.rows) },
          "control",
        );
      }
    });

    const cleanup = () => {
      const set = this.ptyClients.get(key);
      if (!set) return;
      set.delete(ws);
      if (set.size === 0) {
        this.ptyClients.delete(key);
        if (this.isNodeConnected(nodeId)) {
          this.sendNodeNotification(nodeId, "pty.detach", { name }, "control");
        }
      }
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      const attached = await this.callNodeRpc<{
        name: string;
        backend: "builtin" | "herdr";
        status: string;
        history?: string;
        cols?: number;
        rows?: number;
      }>(
        nodeId,
        "pty.attach",
        {
          name,
          ...(opts.cols !== undefined ? { cols: opts.cols } : {}),
          ...(opts.rows !== undefined ? { rows: opts.rows } : {}),
          ...(opts.cwd ? { cwd: opts.cwd } : {}),
          ...(opts.autoStart ? { autoStart: true } : {}),
        },
        { priority: "control", timeoutMs: 15_000 },
      );
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "ready",
            name: attached.name,
            nodeId,
            backend: attached.backend,
            history: attached.history ?? "",
            ...(attached.cols !== undefined ? { cols: attached.cols } : {}),
            ...(attached.rows !== undefined ? { rows: attached.rows } : {}),
          }),
        );
      }
    } catch (err) {
      if (ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.close(1011, "PTY attach failed");
      }
      cleanup();
    }
  }

  private buildProviderModelCatalog(): ProviderCatalogEntry[] {
    const builtin: ProviderCatalogEntry[] = [
      {
        id: "codex-acp",
        label: "OpenAI Codex (ACP)",
        defaultModel: "gpt-5.4",
        models: [
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
          { id: "gpt-5.3-codex", label: "GPT-5.3 Codex", contextWindowTokens: 272_000 },
          { id: "gpt-5-codex", label: "GPT-5 Codex", contextWindowTokens: 200_000 },
          { id: "o3", label: "o3", contextWindowTokens: 200_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "claude-code-acp",
        label: "Claude Code (ACP)",
        defaultModel: "claude-sonnet-4-6",
        models: [
          { id: "claude-opus-4-6", label: "Claude Opus 4.6", contextWindowTokens: 200_000 },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "claude-haiku-4-5", label: "Claude Haiku 4.5", contextWindowTokens: 200_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "gemini-cli",
        label: "Gemini CLI (ACP)",
        defaultModel: "gemini-2.5-pro",
        models: [
          { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindowTokens: 1_000_000 },
          { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash", contextWindowTokens: 1_000_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "agy-acp",
        label: "Antigravity (ACP)",
        defaultModel: "gemini-2.5-pro",
        models: [
          { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro", contextWindowTokens: 1_000_000 },
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
        ],
        availableOnNodes: [],
      },
      {
        id: "opencode",
        label: "OpenCode (ACP)",
        defaultModel: "claude-sonnet-4-6",
        models: [
          { id: "claude-sonnet-4-6", label: "Claude Sonnet 4.6", contextWindowTokens: 200_000 },
          { id: "gpt-5.4", label: "GPT-5.4", contextWindowTokens: 272_000 },
        ],
        availableOnNodes: [],
      },
    ];

    const byId = new Map<string, ProviderCatalogEntry>(
      builtin.map((p) => [p.id, { ...p, models: [...p.models], availableOnNodes: [] }]),
    );

    const ensureEntry = (providerId: string): ProviderCatalogEntry => {
      const existing = byId.get(providerId);
      if (existing) return existing;
      const created: ProviderCatalogEntry = {
        id: providerId,
        label: providerId,
        defaultModel: "default",
        models: [],
        availableOnNodes: [],
      };
      byId.set(providerId, created);
      return created;
    };

    for (const node of this.orchestrator.listNodes()) {
      for (const providerId of node.capabilities.acpProviders ?? []) {
        const entry = ensureEntry(providerId);
        if (!entry.availableOnNodes.includes(node.id)) {
          entry.availableOnNodes.push(node.id);
        }
      }
    }

    for (const bot of this.orchestrator.listBots()) {
      const entry = ensureEntry(bot.defaultProvider);
      if (bot.defaultModel && !entry.models.some((m) => m.id === bot.defaultModel)) {
        entry.models.unshift({ id: bot.defaultModel, label: bot.defaultModel });
      }
      if (entry.defaultModel === "default" && bot.defaultModel) {
        entry.defaultModel = bot.defaultModel;
      }
    }

    for (const sess of this.orchestrator.listSessions()) {
      const entry = ensureEntry(sess.provider);
      if (sess.model && !entry.models.some((m) => m.id === sess.model)) {
        entry.models.push({ id: sess.model, label: sess.model });
      }
    }

    return [...byId.values()].sort(
      (a, b) => b.availableOnNodes.length - a.availableOnNodes.length || a.id.localeCompare(b.id),
    );
  }

  public getUpdateCacheSize(): number {
    return this.cachedLatestUpdates.size;
  }

  private async assertSafeUpdateEndpointUrl(rawUrl: string): Promise<string> {
    const safeUrl = parseSafeUpdateEndpointUrl(rawUrl);
    if (!safeUrl) {
      throw new GuardrailError(
        "INVALID_UPDATER_ENDPOINT",
        "Updater endpoint URL must be a valid http(s) URL",
      );
    }
    const parsed = new URL(safeUrl);
    const hostname = parsed.hostname.replace(/^\[|\]$/g, "");
    if (isIP(hostname) === 0) {
      let records: Array<{ address: string; family?: number }>;
      try {
        records = await this.updateDnsLookup(hostname);
      } catch (err) {
        // Offline / unresolvable DNS degrades to offline_or_unreachable instead of 400
        throw new Error(
          `Failed to resolve updater host "${hostname}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      if (records.length === 0) {
        throw new Error(`Updater host "${hostname}" resolved to no IP addresses`);
      }
      for (const rec of records) {
        if (isDisallowedUpdateIp(rec.address)) {
          throw new GuardrailError(
            "INVALID_UPDATER_ENDPOINT",
            `Updater endpoint host "${hostname}" resolved to disallowed IP "${rec.address}" (SSRF protection)`,
          );
        }
      }
    }
    return safeUrl;
  }

  private async fetchLatestUpdateManifest(
    force = false,
    overrideUrl?: string | null,
  ): Promise<CachedLatestUpdate & { cached: boolean }> {
    const targetUrl = overrideUrl?.trim() || this.updateManifestUrl;
    const now = Date.now();
    const cached = this.cachedLatestUpdates.get(targetUrl);
    if (!force && cached && now - cached.fetchedAt < UPDATE_CACHE_TTL_MS) {
      // Refresh LRU recency on hit
      this.cachedLatestUpdates.delete(targetUrl);
      this.cachedLatestUpdates.set(targetUrl, cached);
      return { ...cached, cached: true };
    }

    let inFlight = this.inFlightUpdateFetches.get(targetUrl);
    if (!inFlight) {
      inFlight = (async () => {
        const isExplicitConfiguredLoopback =
          !overrideUrl?.trim() &&
          this.configuredLoopbackUpdateUrl !== null &&
          targetUrl === this.configuredLoopbackUpdateUrl;
        let currentUrl = isExplicitConfiguredLoopback
          ? targetUrl
          : await this.assertSafeUpdateEndpointUrl(targetUrl);
        let res: Response | null = null;
        for (let hop = 0; hop <= UPDATE_MAX_REDIRECTS; hop += 1) {
          res = await this.updateFetch(currentUrl, {
            headers: { accept: "application/json" },
            redirect: "manual",
            signal: AbortSignal.timeout(8_000),
          });
          if (res.status >= 300 && res.status < 400) {
            const location = res.headers.get("location")?.trim();
            if (!location) {
              throw new Error(
                `Updater manifest returned redirect HTTP ${res.status} without Location header`,
              );
            }
            if (hop >= UPDATE_MAX_REDIRECTS) {
              throw new Error(
                `Updater manifest exceeded maximum redirects (${UPDATE_MAX_REDIRECTS})`,
              );
            }
            let nextUrl: string;
            try {
              nextUrl = new URL(location, currentUrl).toString();
            } catch {
              throw new GuardrailError(
                "INVALID_UPDATER_ENDPOINT",
                `Updater redirect Location "${location}" is not a valid URL`,
              );
            }
            currentUrl = await this.assertSafeUpdateEndpointUrl(nextUrl);
            continue;
          }
          break;
        }
        if (!res || !res.ok) {
          throw new Error(`Updater manifest returned HTTP ${res?.status ?? "unknown"}`);
        }
        const raw = (await res.json()) as {
          version?: unknown;
          notes?: unknown;
          pub_date?: unknown;
          platforms?: unknown;
          releaseUrl?: unknown;
        };
        const version = typeof raw.version === "string" ? raw.version.trim() : "";
        if (!version) {
          throw new Error("Updater manifest is missing a valid version field");
        }
        const entry: CachedLatestUpdate = {
          version,
          ...(typeof raw.notes === "string" ? { notes: raw.notes } : {}),
          ...(typeof raw.pub_date === "string" ? { pub_date: raw.pub_date } : {}),
          ...(raw.platforms && typeof raw.platforms === "object" && !Array.isArray(raw.platforms)
            ? { platforms: raw.platforms as Record<string, unknown> }
            : {}),
          releaseUrl:
            typeof raw.releaseUrl === "string" && raw.releaseUrl.trim()
              ? raw.releaseUrl.trim()
              : DEFAULT_RELEASE_PAGE_URL,
          fetchedAt: Date.now(),
        };
        if (this.cachedLatestUpdates.has(targetUrl)) {
          this.cachedLatestUpdates.delete(targetUrl);
        } else {
          while (this.cachedLatestUpdates.size >= UPDATE_CACHE_MAX_ENTRIES) {
            const oldestKey = this.cachedLatestUpdates.keys().next().value;
            if (oldestKey === undefined) break;
            this.cachedLatestUpdates.delete(oldestKey);
          }
        }
        this.cachedLatestUpdates.set(targetUrl, entry);
        return entry;
      })().finally(() => {
        this.inFlightUpdateFetches.delete(targetUrl);
      });
      this.inFlightUpdateFetches.set(targetUrl, inFlight);
    }

    const fresh = await inFlight;
    return { ...fresh, cached: false };
  }

  private enqueueFrame(conn: ConnectedNode, priority: WirePriority, payload: string): void {
    if (priority === "control") {
      conn.controlQueue.push(payload);
    } else if (priority === "stream") {
      if (conn.streamQueue.length > 64) {
        conn.streamQueue.shift(); // bounded backpressure: drop oldest stream frame, never starve control!
      }
      conn.streamQueue.push(payload);
    } else {
      conn.normalQueue.push(payload);
    }
    this.flushNodeQueue(conn);
  }

  private flushNodeQueue(conn: ConnectedNode): void {
    if (conn.flushing || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.flushing = true;
    try {
      while (conn.ws.readyState === conn.ws.OPEN) {
        const next =
          conn.controlQueue.shift() ?? conn.normalQueue.shift() ?? conn.streamQueue.shift();
        if (!next) break;
        conn.ws.send(next);
      }
    } finally {
      conn.flushing = false;
    }
  }

  // ---------- HTTP REST + MCP-over-ACP + Artifact + Webhook + PWA API ----------

  private buildHttpApp(): Hono {
    const app = new Hono();

    app.onError((err, c) => {
      if (err instanceof IdempotencyConflictError) {
        return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
      }
      if (err instanceof NodeNotConnectedError) {
        return c.json({ error: "NODE_OFFLINE", message: err.message }, 503);
      }
      if (err instanceof KnowledgeGuardError) {
        const status = err.code === "KNOWLEDGE_FILE_NOT_FOUND" ? 404 : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if (err instanceof GuardrailError) {
        const status =
          err.code === "NODE_OFFLINE" || err.code === "LIFECYCLE_LAUNCHER_UNAVAILABLE"
            ? 503
            : err.code.endsWith("_NOT_FOUND")
              ? 404
              : err.code.startsWith("FORBIDDEN_") ||
                  err.code.endsWith("_FORBIDDEN") ||
                  err.code === "PERMISSION_DENIED"
                ? 403
                : 400;
        return c.json({ error: err.code, message: err.message }, status);
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
      }
      console.error("[nous hub] Unhandled HTTP error:", err);
      return c.json({ error: "INTERNAL_ERROR", message: "Internal server error" }, 500);
    });

    // Strict Origin allowlist CORS (never reflect arbitrary untrusted Origins)
    app.use("*", async (c, next) => {
      const origin = c.req.header("origin");
      if (origin) {
        if (this.isOriginAllowed(origin, c.req.header("host"))) {
          c.header("Access-Control-Allow-Origin", origin);
          c.header("Access-Control-Allow-Credentials", "true");
          c.header("Vary", "Origin");
          c.header("Access-Control-Allow-Methods", "GET,POST,PUT,PATCH,DELETE,OPTIONS");
          c.header(
            "Access-Control-Allow-Headers",
            "content-type,authorization,idempotency-key,x-caller-id,x-session-id,x-filename",
          );
          if (c.req.method === "OPTIONS") {
            return c.body(null, 204);
          }
        } else if (c.req.method === "OPTIONS") {
          return c.json({ error: "CORS_ORIGIN_DENIED" }, 403);
        }
      } else if (c.req.method === "OPTIONS") {
        return c.body(null, 204);
      }
      await next();
    });

    // Minimal liveness probe (zero topology/channel leakage)
    app.get("/health", (c) =>
      c.json({
        ok: true,
        timestamp: Date.now(),
      }),
    );

    // Session-scoped MCP-over-ACP HTTP JSON-RPC 2.0 endpoint (credential-isolated Hub tools!)
    app.post("/mcp/v1/sessions/:sessionId", async (c) => {
      const sessionId = c.req.param("sessionId");
      const auth = c.req.header("authorization") ?? "";
      const token = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
      if (!this.tools.verifySessionToken(sessionId, token)) {
        return c.json({ error: "UNAUTHORIZED_MCP_SESSION" }, 401);
      }
      const body = (await c.req.json()) as {
        jsonrpc?: string;
        id?: string | number | null;
        method?: string;
        params?: Record<string, unknown>;
      };
      const response = await this.tools.handleMcpJsonRpc(sessionId, body);
      if (
        body.id === undefined &&
        typeof body.method === "string" &&
        body.method.startsWith("notifications/")
      ) {
        return c.body(null, 202);
      }
      return c.json(response);
    });

    // One-time Token -> HttpOnly Session Cookie login endpoint for Web PWA / Tauri
    app.post("/api/v1/auth/session", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { token?: string };
      const provided = typeof body.token === "string" ? body.token.trim() : "";
      if (!provided || !timingSafeTokenEqual(provided, this.apiToken)) {
        return c.json({ error: "UNAUTHORIZED" }, 401);
      }
      const maxAgeSec = 7 * 24 * 60 * 60;
      const expiresAt = Date.now() + maxAgeSec * 1000;
      const signed = signSessionCookie(this.cookieSecret, expiresAt);
      const isHttps =
        c.req.header("x-forwarded-proto") === "https" || c.req.url.startsWith("https://");
      const securePart = isHttps ? "; Secure" : "";
      c.header(
        "Set-Cookie",
        `${SESSION_COOKIE_NAME}=${encodeURIComponent(signed)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${maxAgeSec}${securePart}`,
      );
      return c.json({ ok: true, expiresAt });
    });

    app.delete("/api/v1/auth/session", (c) => {
      c.header(
        "Set-Cookie",
        `${SESSION_COOKIE_NAME}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`,
      );
      return c.json({ ok: true });
    });

    // Webhook channel ingress (authenticates via per-webhook HMAC signature)
    app.post("/api/v1/webhooks/:channelId", async (c) => {
      const channelId = c.req.param("channelId");
      const adapter = this.channels.getAdapter(channelId);
      if (!adapter || !(adapter instanceof WebhookChannelAdapter)) {
        return c.json({ error: "WEBHOOK_CHANNEL_NOT_FOUND" }, 404);
      }
      const rawBody = Buffer.from(await c.req.arrayBuffer());
      const headers: Record<string, string | undefined> = {};
      c.req.raw.headers.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
      const res = await adapter.handleHttpRequest({ rawBody, headers });
      if (!res.accepted) {
        const status =
          res.reason === "INVALID_JSON" ? 400 : res.reason === "ADAPTER_NOT_STARTED" ? 503 : 401;
        return c.json({ error: res.reason ?? "REJECTED" }, status);
      }
      return c.json({ ok: true }, 202);
    });

    // Lightweight gzip response compression for JSON responses >= 2 KB on /api/v1/*
    app.use("/api/v1/*", async (c, next) => {
      await next();
      if (c.req.path === "/api/v1/web-bundle/file") return;
      if (!acceptsGzipEncoding(c.req.header("accept-encoding"))) return;
      const res = c.res;
      if (!res || res.status !== 200 || !res.body) return;
      if (res.headers.has("content-encoding")) return;
      const contentType = res.headers.get("content-type") ?? "";
      if (!contentType.toLowerCase().includes("application/json")) return;
      const declaredLength = Number(res.headers.get("content-length"));
      if (Number.isFinite(declaredLength) && declaredLength > 0 && declaredLength < HUB_JSON_GZIP_MIN_BYTES) {
        return;
      }
      const rawBuf = Buffer.from(await res.arrayBuffer());
      const headers = new Headers(res.headers);
      if (rawBuf.byteLength < HUB_JSON_GZIP_MIN_BYTES) {
        c.res = new Response(rawBuf, {
          status: res.status,
          statusText: res.statusText,
          headers,
        });
        return;
      }
      const compressed = await gzipAsync(rawBuf);
      headers.set("content-encoding", "gzip");
      headers.set("content-length", String(compressed.byteLength));
      const existingVary = headers.get("vary");
      if (!existingVary) {
        headers.set("vary", "Accept-Encoding");
      } else if (!existingVary.toLowerCase().includes("accept-encoding")) {
        headers.set("vary", `${existingVary}, Accept-Encoding`);
      }
      c.res = new Response(compressed, {
        status: res.status,
        statusText: res.statusText,
        headers,
      });
    });

    // Mandatory control-plane authentication for all remaining /api/v1/* endpoints
    app.use("/api/v1/*", async (c, next) => {
      const reqPath = c.req.path;
      // Signed artifact download URLs carry their own short-lived HMAC query token
      if (
        c.req.method === "GET" &&
        /^\/api\/v1\/artifacts\/[^/]+$/.test(reqPath) &&
        Boolean(c.req.query("token"))
      ) {
        await next();
        return;
      }
      const authed = this.isControlRequestAuthorized({
        authorization: c.req.header("authorization"),
        cookie: c.req.header("cookie"),
      });
      if (!authed) {
        return c.json(
          { error: "UNAUTHORIZED", message: "Valid Hub API Bearer token or session cookie required" },
          401,
        );
      }
      await next();
    });

    app.get("/api/v1/auth/status", (c) => c.json({ authenticated: true }));

    // Authenticated control-plane health & lifecycle telemetry endpoint
    app.get("/api/v1/health", (c) => c.json(this.buildHealthSnapshot()));

    // Native Self-Lifecycle Management REST API (owner token / cookie authenticated)
    app.get("/api/v1/lifecycle/status", (c) => {
      const operationId = c.req.query("operationId")?.trim() || undefined;
      const rawLimit = Number(c.req.query("limit") ?? 20);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(100, Math.trunc(rawLimit))) : 20;
      const payload = this.buildLifecycleStatusPayload(operationId, limit);
      if (operationId && !payload) {
        return c.json(
          { error: "LIFECYCLE_OPERATION_NOT_FOUND", message: `Unknown lifecycle operation: ${operationId}` },
          404,
        );
      }
      return c.json(payload);
    });

    app.get("/api/v1/lifecycle/status/:operationId", (c) => {
      const operationId = c.req.param("operationId");
      const payload = this.buildLifecycleStatusPayload(operationId, 1);
      if (!payload) {
        return c.json(
          { error: "LIFECYCLE_OPERATION_NOT_FOUND", message: `Unknown lifecycle operation: ${operationId}` },
          404,
        );
      }
      return c.json(payload);
    });

    app.post("/api/v1/lifecycle/restart", async (c) => {
      const raw = await c.req.json().catch(() => ({}));
      const input = LifecycleRestartRequestSchema.parse(raw);
      const receipt = await this.launchLifecycleOperation({
        action: "restart",
        profile: input.profile,
        target: input.target,
        healthTimeoutSec: input.healthTimeoutSec,
        noRollback: false,
        detached: input.detached,
        reportSessionId: input.reportSessionId ?? null,
        reportBotId: input.reportBotId ?? null,
      });
      return c.json(receipt, 202);
    });

    app.post("/api/v1/lifecycle/upgrade", async (c) => {
      const raw = await c.req.json().catch(() => ({}));
      const input = LifecycleUpgradeRequestSchema.parse(raw);
      const receipt = await this.launchLifecycleOperation({
        action: "upgrade",
        profile: input.profile,
        target: input.target,
        fromRelease: input.fromRelease,
        fromLocal: input.fromLocal,
        releaseBaseUrl: input.releaseBaseUrl,
        installDir: input.installDir,
        healthTimeoutSec: input.healthTimeoutSec,
        noRollback: input.noRollback,
        detached: input.detached,
        reportSessionId: input.reportSessionId ?? null,
        reportBotId: input.reportBotId ?? null,
      });
      return c.json(receipt, 202);
    });

    // Hot-reloadable Web bundle distribution endpoints for Tauri desktop thin shell
    app.get("/api/v1/web-bundle/manifest", (c) => {
      try {
        const manifest = this.webBundles.getManifest();
        c.header("Cache-Control", "no-store");
        return c.json(manifest, 200);
      } catch (err) {
        if (err instanceof WebBundleLimitError) {
          return c.json({ error: "WEB_BUNDLE_LIMIT_EXCEEDED", message: err.message }, 500);
        }
        throw err;
      }
    });

    app.get("/api/v1/web-bundle/file", (c) => {
      const relPath = c.req.query("path");
      const result = this.webBundles.readFile(relPath);
      if (!result.ok) {
        return c.json({ error: result.error, message: result.message }, result.status);
      }
      return new Response(new Uint8Array(result.bytes), {
        status: 200,
        headers: {
          "content-type": result.mimeType,
          "content-length": String(result.size),
          "x-nous-file-sha256": result.sha256,
          "cache-control": "no-store",
        },
      });
    });

    app.get("/api/v1/nodes", (c) => c.json({ nodes: this.orchestrator.listNodes() }));
    app.post("/api/v1/nodes/enroll-token", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as {
        ttlSeconds?: number;
        maxUses?: number;
        note?: string;
      };
      const ttlMs =
        typeof body.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds) && body.ttlSeconds > 0
          ? Math.min(24 * 60 * 60_000, Math.round(body.ttlSeconds * 1000))
          : 15 * 60_000;
      const maxUses =
        typeof body.maxUses === "number" && Number.isFinite(body.maxUses) && body.maxUses >= 1
          ? Math.min(100, Math.floor(body.maxUses))
          : 1;
      const minted = this.issueNodeEnrollToken({ ttlMs, maxUses, note: body.note });
      return c.json({ ...minted, wsNodeUrl: this.wsNodeUrl }, 201);
    });
    app.delete("/api/v1/nodes/:id", (c) => {
      try {
        const nodeId = c.req.param("id");
        const existing = this.orchestrator.getNode(nodeId);
        if (!existing) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
        }
        if (this.isNodeConnected(nodeId)) {
          return c.json(
            {
              error: "NODE_ONLINE",
              message: `Cannot delete online node "${nodeId}"; disconnect it first`,
            },
            409,
          );
        }
        const force = c.req.query("force") === "true" || c.req.query("force") === "1";
        const pendingApprovalsBefore = this.orchestrator.listPendingApprovals(200);
        const res = this.orchestrator.deleteNode(nodeId, { force });
        if (!res.deleted) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
        }
        const deletedSessionSet = new Set(res.deletedSessionIds);
        const cancelledApprovals = pendingApprovalsBefore
          .filter((a) => deletedSessionSet.has(a.sessionId))
          .map((a) => a.approvalId);
        for (const deletedId of res.deletedSessionIds) {
          this.cleanupDeletedSessionMemory(deletedId);
        }
        this.wakeAffectedBatchParents(res.affectedBatchParents);
        this.broadcastUi({
          scope: "durable",
          event: {
            kind: "node_deleted",
            payload: {
              nodeId,
              deletedSessionIds: res.deletedSessionIds,
              deletedProjectIds: res.deletedProjectIds,
              cancelledApprovals,
            },
            createdAt: Date.now(),
          },
        });
        return c.json({
          deleted: true,
          nodeId,
          deletedSessionIds: res.deletedSessionIds,
          deletedProjectIds: res.deletedProjectIds,
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "NODE_ONLINE" || err.code === "NODE_IN_USE"
              ? 409
              : err.code.endsWith("_NOT_FOUND")
                ? 404
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });
    app.post("/api/v1/nodes/:id/dismiss-offline", (c) => {
      try {
        const nodeId = c.req.param("id");
        if (this.isNodeConnected(nodeId)) {
          return c.json(
            {
              error: "NODE_ONLINE",
              message: `Node "${nodeId}" is currently online and cannot be dismissed as offline`,
            },
            409,
          );
        }
        const dismissed = this.orchestrator.dismissOfflineNode(nodeId);
        this.broadcastNodeStatus(nodeId, "offline", {
          action: "dismiss_offline",
          offlineDismissedAt: dismissed.dismissedAt,
        });
        this.broadcastUi({
          scope: "durable",
          event: {
            kind: "inbox_updated",
            payload: {
              action: "dismiss_offline_node",
              nodeId,
              dismissedAt: dismissed.dismissedAt,
            },
            createdAt: Date.now(),
          },
        });
        return c.json({
          ok: true,
          nodeId: dismissed.nodeId,
          dismissedAt: dismissed.dismissedAt,
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "NODE_ONLINE"
              ? 409
              : err.code === "NODE_NOT_FOUND"
                ? 404
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });
    app.get("/api/v1/bots", (c) => c.json({ bots: this.orchestrator.listBots() }));

    app.post("/api/v1/bots", async (c) => {
      try {
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["createBot"]>[0];
        const bot = this.orchestrator.createBot(body);
        return c.json({ bot }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.patch("/api/v1/bots/:id", async (c) => {
      try {
        const botRef = c.req.param("id");
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["updateBot"]>[1];
        const bot = this.orchestrator.updateBot(botRef, body);
        if (!bot) {
          return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
        }
        return c.json({ bot });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.delete("/api/v1/bots/:id", (c) => {
      const botRef = c.req.param("id");
      const existing = this.orchestrator.getBotByNameOrId(botRef);
      if (!existing) {
        return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      }
      // Best-effort cancel any active runs & purge node fencedGenerations before removing bot sessions
      const botSessions = this.orchestrator.listSessions().filter((s) => s.botId === existing.id);
      for (const s of botSessions) {
        const active = this.orchestrator.getActiveRun(s.id);
        const targetNodeId = active?.nodeId ?? s.nodeId;
        if (this.isNodeConnected(targetNodeId)) {
          this.sendNodeNotification(
            targetNodeId,
            "session.cancel",
            {
              sessionId: s.id,
              ...(active ? { runId: active.runId } : {}),
              newGeneration: (active?.generation ?? s.generation) + 1,
              reason: "bot_deleted",
            },
            "control",
          );
        }
      }
      const res = this.orchestrator.deleteBot(existing.id);
      for (const deletedId of res.deletedSessionIds) {
        this.cleanupDeletedSessionMemory(deletedId);
      }
      this.wakeAffectedBatchParents(res.affectedBatchParents);
      return c.json({ deleted: res.deleted, botId: res.botId });
    });

    app.get("/api/v1/sessions/search", (c) => {
      const q = c.req.query("q") ?? "";
      const limit = Number(c.req.query("limit") ?? 20);
      const rawBotId = c.req.query("botId")?.trim() || undefined;
      const botId = rawBotId
        ? (this.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
        : undefined;
      const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
      const includeArchivedParam = c.req.query("includeArchived");
      const includeArchived =
        includeArchivedParam === "false" || includeArchivedParam === "0"
          ? false
          : includeArchivedParam === "true" || includeArchivedParam === "1"
            ? true
            : undefined;
      return c.json({
        hits: this.orchestrator.searchSessionEvents(q, limit, {
          ...(botId ? { botId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(includeArchived !== undefined ? { includeArchived } : {}),
        }),
      });
    });

    app.get("/api/v1/sessions", (c) => {
      const archivedParam = c.req.query("archived");
      const archived =
        archivedParam === "true" || archivedParam === "1"
          ? true
          : archivedParam === "false" || archivedParam === "0"
            ? false
            : undefined;
      const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
      const rawBotId = c.req.query("botId")?.trim() || undefined;
      const botId = rawBotId
        ? (this.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
        : undefined;
      const hasOpts = archived !== undefined || Boolean(workstreamId) || Boolean(botId);
      const sessions = this.orchestrator
        .listSessions(
          hasOpts
            ? {
                ...(archived !== undefined ? { archived } : {}),
                ...(workstreamId ? { workstreamId } : {}),
                ...(botId ? { botId } : {}),
              }
            : undefined,
        )
        .map((s) => this.mergeLiveSessionUsage(s));
      return c.json({ sessions });
    });

    app.get("/api/v1/sessions/:id", (c) => {
      const sessionId = c.req.param("id");
      const session = this.orchestrator.getSession(sessionId);
      if (!session) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      return c.json({ session: this.mergeLiveSessionUsage(session) });
    });

    app.get("/api/v1/sessions/:id/rollover-chain", (c) => {
      try {
        const sessionId = c.req.param("id");
        return c.json(
          this.redactRolloverChainContinuityBriefs(
            this.orchestrator.getSessionRolloverChain(sessionId),
          ),
        );
      } catch (err) {
        if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
          return c.json({ error: err.code, message: err.message }, 404);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/sessions", async (c) => {
      try {
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["createSession"]>[0];
        if (typeof body?.workstreamId === "string" && body.workstreamId.trim()) {
          const ws = this.orchestrator.getWorkstream(body.workstreamId.trim());
          if (ws && ws.status === "archived") {
            return c.json(
              { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
              400,
            );
          }
        }
        const session = this.orchestrator.createSession(body);
        if (session.workstreamId) {
          this.broadcastWorkstreamUpdate(session.workstreamId, "session_created", {
            sessionId: session.id,
          });
        }
        return c.json({ session }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.patch("/api/v1/sessions/:id", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const raw = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
        if (raw.title !== undefined && raw.title !== null && typeof raw.title !== "string") {
          return c.json({ error: "INVALID_TITLE", message: "title must be a string or null" }, 400);
        }
        const includeSubtree = raw.includeSubtree === true;
        const parsed = SessionUpdateInputSchema.parse(raw);
        const existing = this.orchestrator.getSession(sessionId);
        if (!existing) {
          return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
        }
        if (parsed.workstreamId) {
          if (parsed.workstreamId !== existing.workstreamId) {
            const ws = this.orchestrator.getWorkstream(parsed.workstreamId);
            if (ws && ws.status === "archived") {
              return c.json(
                { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
                400,
              );
            }
          }
        }

        let updatedSessionIds: string[] | undefined;
        let session: SessionRecord | null;
        if (parsed.workstreamId !== undefined && includeSubtree) {
          const bindRes = this.orchestrator.bindSessionToWorkstream(
            sessionId,
            parsed.workstreamId ?? null,
            { includeSubtree: true },
          );
          updatedSessionIds = bindRes.updatedSessionIds;
          const { workstreamId: _ignoredWsId, ...restPatch } = parsed;
          session =
            Object.keys(restPatch).length > 0
              ? this.orchestrator.updateSession(sessionId, restPatch)
              : this.orchestrator.getSession(sessionId);
        } else {
          session = this.orchestrator.updateSession(sessionId, parsed);
        }
        if (!session) {
          return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
        }
        if (parsed.archived === true && session.archived) {
          this.reclaimSessionBrowserLeases(sessionId);
          if (this.cleanupSessionTakeoverRuntimeState(sessionId, { unpauseOnNode: false })) {
            this.broadcastBrowserTakeoversUpdated("superseded", undefined, {
              reason: "session_archived",
              sessionId,
            });
          }
        }
        if (parsed.workstreamId !== undefined && existing.workstreamId !== session.workstreamId) {
          if (existing.workstreamId) {
            this.broadcastWorkstreamUpdate(existing.workstreamId, "sessions_bound", {
              updatedSessionIds: updatedSessionIds ?? [sessionId],
            });
          }
          if (session.workstreamId) {
            this.broadcastWorkstreamUpdate(session.workstreamId, "sessions_bound", {
              updatedSessionIds: updatedSessionIds ?? [sessionId],
            });
          }
        }
        return c.json({
          session,
          ...(updatedSessionIds ? { updatedSessionIds } : {}),
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.delete("/api/v1/sessions/:id", (c) => {
      const sessionId = c.req.param("id");
      const existing = this.orchestrator.getSession(sessionId);
      const pendingApprovalsBefore = this.orchestrator.listPendingApprovals(200);
      const pendingTakeoversBefore = this.orchestrator.listPendingBrowserTakeovers();
      const active = this.orchestrator.getActiveRun(sessionId);
      const cancelNodeId = active?.nodeId ?? existing?.nodeId;
      if (cancelNodeId && this.isNodeConnected(cancelNodeId)) {
        this.sendNodeNotification(
          cancelNodeId,
          "session.cancel",
          {
            sessionId,
            ...(active ? { runId: active.runId } : {}),
            newGeneration: (active?.generation ?? existing?.generation ?? 1) + 1,
            reason: "session_deleted",
          },
          "control",
        );
      }
      const res = this.orchestrator.deleteSession(sessionId);
      if (!res.deleted) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      const deletedSet = new Set(res.deletedSessionIds);
      const cancelledApprovals = pendingApprovalsBefore
        .filter((a) => deletedSet.has(a.sessionId))
        .map((a) => a.approvalId);
      const deletedTakeovers = pendingTakeoversBefore
        .filter((t) => deletedSet.has(t.sessionId))
        .map((t) => t.id);
      for (const deletedId of res.deletedSessionIds) {
        this.cleanupDeletedSessionMemory(deletedId);
      }
      this.wakeAffectedBatchParents(res.affectedBatchParents);
      const now = Date.now();
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "session_deleted",
          sessionId,
          payload: {
            sessionId,
            deletedSessionIds: res.deletedSessionIds,
            cancelledApprovals,
          },
          createdAt: now,
        },
      });
      if (cancelledApprovals.length > 0) {
        this.broadcastUi({
          scope: "durable",
          event: {
            kind: "approvals_updated",
            sessionId,
            payload: {
              reason: "session_deleted",
              sessionId,
              cancelledApprovals,
            },
            createdAt: now,
          },
        });
      }
      if (deletedTakeovers.length > 0) {
        this.broadcastBrowserTakeoversUpdated("deleted", undefined, {
          reason: "session_deleted",
          sessionId,
          deletedTakeoverIds: deletedTakeovers,
        });
      }
      if (existing?.workstreamId) {
        this.broadcastWorkstreamUpdate(existing.workstreamId, "session_deleted", {
          sessionId,
          deletedSessionIds: res.deletedSessionIds,
        });
      }
      return c.json({ ...res, cancelledApprovals });
    });

    app.post("/api/v1/sessions/:id/turns", async (c) => {
      try {
        const sessionId = c.req.param("id");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = SubmitTurnRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        const callerId = c.req.header("x-caller-id") ?? "http";
        const requestId = c.req.header("idempotency-key") ?? randomUUID();
        const reqBaseUrl = this.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const resolvedArtifacts = this.resolveTurnArtifacts(body.artifacts, reqBaseUrl);

        const receipt = await this.submitTurnWithBriefRefreshAsync({
          callerId,
          requestId,
          sessionId,
          userPrompt: body.userPrompt,
          cwd: body.cwd,
          systemPrompt: body.systemPrompt,
          ...(typeof body.systemContextUpdate === "string" && body.systemContextUpdate.trim()
            ? { systemContextUpdate: body.systemContextUpdate }
            : {}),
          ...(body.allowNewRootOnBudgetExceeded === true
            ? { allowNewRootOnBudgetExceeded: true }
            : {}),
          artifacts: resolvedArtifacts,
          permissionLevel: body.permissionLevel,
          acpPermissionPolicy: body.acpPermissionPolicy,
          mcpServers:
            body.mcpServers && body.mcpServers.length > 0 ? body.mcpServers : undefined,
          useSandbox: body.useSandbox ?? this.defaultUseSandbox,
        });
        const safeReceipt = receipt.continuityBrief
          ? { ...receipt, continuityBrief: redactSecrets(receipt.continuityBrief) }
          : receipt;
        return c.json(safeReceipt, 202);
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "INVALID_REQUEST", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/steer", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const body = (await c.req.json().catch(() => ({}))) as { text?: string; artifacts?: unknown[] };
        const reqBaseUrl = this.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const resolvedArtifacts = this.resolveTurnArtifacts(body.artifacts, reqBaseUrl);
        const rawText = typeof body.text === "string" ? body.text.trim() : "";
        const text = rawText || (resolvedArtifacts.length > 0 ? "[Attached files]" : "");
        if (!text) {
          return c.json({ error: "INVALID_STEER", message: "text or artifacts is required" }, 400);
        }
        const active = this.orchestrator.getActiveRun(sessionId);
        if (!active) {
          return c.json({ delivered: false, mode: "not_running" }, 409);
        }
        const result = await this.callNodeRpc<{ delivered: boolean; mode: string }>(
          active.nodeId,
          "session.steer",
          {
            sessionId,
            runId: active.runId,
            generation: active.generation,
            text,
            ...(resolvedArtifacts.length > 0 ? { artifacts: resolvedArtifacts } : {}),
          },
          { priority: "control", timeoutMs: 10_000 },
        );
        if (result.delivered) {
          this.orchestrator.recordSteerEvent({
            sessionId,
            runId: active.runId,
            generation: active.generation,
            text,
            mode: result.mode,
            ...(resolvedArtifacts.length > 0 ? { artifacts: resolvedArtifacts } : {}),
          });
        }
        return c.json({ ok: result.delivered, runId: active.runId, ...result });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/cancel", async (c) => {
      const sessionId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as { reason?: string };
      const pendingTakeoversBefore = this.orchestrator.listPendingBrowserTakeovers();
      const res = this.orchestrator.cancelSessionTree(sessionId, body.reason);
      const cancelledSet = new Set(res.cancelledSessionIds);
      const cancelledTakeovers = pendingTakeoversBefore
        .filter((t) => cancelledSet.has(t.sessionId))
        .map((t) => t.id);
      let runtimeChanged = cancelledTakeovers.length > 0;
      for (const cancelledId of res.cancelledSessionIds) {
        this.reclaimSessionBrowserLeases(cancelledId);
        if (this.cleanupSessionTakeoverRuntimeState(cancelledId, { unpauseOnNode: false })) {
          runtimeChanged = true;
        }
      }
      if (runtimeChanged) {
        this.broadcastBrowserTakeoversUpdated("cancelled", undefined, {
          reason: "session_cancel",
          sessionIds: res.cancelledSessionIds,
          cancelledTakeoverIds: cancelledTakeovers,
        });
      }
      this.wakeAffectedBatchParents(res.affectedBatchParents);
      return c.json(res);
    });

    app.post("/api/v1/sessions/:id/switch-model", async (c) => {
      const sessionId = c.req.param("id");
      const body = (await c.req.json()) as {
        provider?: string;
        model: string;
        effort?: "low" | "medium" | "high" | "xhigh";
        contextWindowTokens?: number;
      };
      const session = this.orchestrator.switchModel({ sessionId, ...body });
      return c.json({ session });
    });

    app.get("/api/v1/sessions/:id/events", (c) => {
      const sessionId = c.req.param("id");
      const rawLimit = c.req.query("limit");
      const rawAfterSeq = c.req.query("afterSeq");
      const rawBeforeSeq = c.req.query("beforeSeq");
      const rawTail = c.req.query("tail");
      const includeSuperseded =
        c.req.query("includeSuperseded") === "1" || c.req.query("includeSuperseded") === "true";
      const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
      const afterSeq = rawAfterSeq !== undefined ? Number(rawAfterSeq) : undefined;
      const beforeSeq = rawBeforeSeq !== undefined ? Number(rawBeforeSeq) : undefined;
      const tail = rawTail !== undefined ? Number(rawTail) : undefined;
      if (
        rawBeforeSeq !== undefined &&
        (beforeSeq === undefined || !Number.isFinite(beforeSeq) || !Number.isInteger(beforeSeq) || beforeSeq < 0)
      ) {
        return c.json(
          { error: "VALIDATION_ERROR", message: "beforeSeq must be a non-negative integer" },
          400,
        );
      }
      const events = this.orchestrator.listSessionEvents(sessionId, {
        ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
        ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
        ...(beforeSeq !== undefined && Number.isFinite(beforeSeq) ? { beforeSeq } : {}),
        ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
        ...(includeSuperseded ? { includeSuperseded: true } : {}),
      });
      const earliestSeq = events.length > 0 ? events[0]!.seq : undefined;
      const hasMore =
        earliestSeq !== undefined
          ? this.orchestrator.countSessionEventsBefore(sessionId, earliestSeq, {
              includeSuperseded,
            }) > 0
          : false;
      const rawSession = this.orchestrator.getSession(sessionId);
      const safeSession = rawSession ? this.redactSessionContinuityBrief(rawSession) : null;
      const safeEvents = events.map((ev) => {
        if (
          ev.kind === "session_rolled_over" &&
          ev.payload &&
          typeof ev.payload === "object" &&
          !Array.isArray(ev.payload) &&
          typeof (ev.payload as { continuityBrief?: unknown }).continuityBrief === "string"
        ) {
          const p = ev.payload as Record<string, unknown>;
          return {
            ...ev,
            payload: {
              ...p,
              continuityBrief: redactSecrets(String(p.continuityBrief)),
            },
          };
        }
        if (ev.kind === "browser_takeover_req") {
          return {
            ...ev,
            payload: this.enrichTakeoverEventPayload(ev.payload),
          };
        }
        return ev;
      });
      return c.json({
        session: safeSession,
        events: safeEvents,
        hasMore,
      });
    });

    app.get("/api/v1/approvals", (c) => {
      const rawLimit = c.req.query("limit");
      const parsedLimit = rawLimit !== undefined ? Number(rawLimit) : 50;
      const limit =
        Number.isFinite(parsedLimit) && parsedLimit > 0 ? Math.min(200, Math.trunc(parsedLimit)) : 50;
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const all = this.orchestrator.listPendingApprovals(limit);
      const approvals = sessionId ? all.filter((a) => a.sessionId === sessionId) : all;
      return c.json({ approvals });
    });

    app.post("/api/v1/approvals/:approvalId/resolve", async (c) => {
      const approvalId = c.req.param("approvalId");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const parsed = ApprovalResolutionSchema.pick({
        sessionId: true,
        decision: true,
        resolvedBy: true,
        reason: true,
      }).parse(raw);

      const res = this.orchestrator.resolveApproval({
        approvalId,
        sessionId: parsed.sessionId,
        decision: parsed.decision,
        resolvedBy: parsed.resolvedBy,
        reason: parsed.reason,
        dispatchToNode: !this.tools.isPendingHubApproval(approvalId),
      });
      return c.json({ ok: true, ...res });
    });

    // Knowledge & Skill Drafts API
    app.get("/api/v1/knowledge/context", (c) => {
      const botRef = c.req.query("botId");
      const target = botRef ? this.botKnowledgeTarget(this.orchestrator.getBotByNameOrId(botRef)) : undefined;
      return c.json(this.knowledge.compileTurnContext(target));
    });

    app.get("/api/v1/knowledge/skills/:name", (c) => {
      const name = c.req.param("name");
      const botRef = c.req.query("botId");
      const refPath = c.req.query("reference");
      const target = botRef ? this.botKnowledgeTarget(this.orchestrator.getBotByNameOrId(botRef)) : undefined;
      if (refPath) {
        const ref = this.knowledge.loadSkillReference(name, refPath, target);
        if (!ref) return c.json({ error: "SKILL_REFERENCE_NOT_FOUND" }, 404);
        return c.json({ reference: ref });
      }
      const skill = this.knowledge.loadSkill(name, target);
      if (!skill) return c.json({ error: "SKILL_NOT_FOUND" }, 404);
      return c.json({ skill });
    });

    // Direct-edit Knowledge CRUD (Bot & Global)
    const handleKnowledgeError = (err: unknown) => {
      if (err instanceof KnowledgeGuardError) {
        const status = err.code === "KNOWLEDGE_FILE_NOT_FOUND" ? 404 : 400;
        return { status, body: { error: err.code, message: err.message } } as const;
      }
      if (err instanceof Error && err.name === "ZodError") {
        return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
      }
      return null;
    };

    app.get("/api/v1/bots/:id/knowledge/tree", (c) => {
      const botRef = c.req.param("id");
      const bot = this.orchestrator.getBotByNameOrId(botRef);
      if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      const target = this.botKnowledgeTarget(bot);
      return c.json(this.knowledge.listKnowledgeTree(target));
    });

    app.get("/api/v1/bots/:id/knowledge/file", async (c) => {
      const botRef = c.req.param("id");
      const bot = this.orchestrator.getBotByNameOrId(botRef);
      if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      const filePath = c.req.query("path") ?? "";
      try {
        const res = await this.knowledge.readKnowledgeFile(filePath, {
          target: this.botKnowledgeTarget(bot),
        });
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.put("/api/v1/bots/:id/knowledge/file", async (c) => {
      const botRef = c.req.param("id");
      const bot = this.orchestrator.getBotByNameOrId(botRef);
      if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      try {
        const body = KnowledgeFileWriteInputSchema.parse(await c.req.json());
        const res = await this.knowledge.writeKnowledgeFile(body.path, body.content, {
          target: this.botKnowledgeTarget(bot),
          commitMessage: body.commitMessage,
          confirmGlobal: body.confirmGlobal,
        });
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.delete("/api/v1/bots/:id/knowledge/file", async (c) => {
      const botRef = c.req.param("id");
      const bot = this.orchestrator.getBotByNameOrId(botRef);
      if (!bot) return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${botRef}` }, 404);
      const filePath = c.req.query("path") ?? "";
      const confirmGlobal = c.req.query("confirmGlobal") === "true";
      try {
        const res = await this.knowledge.deleteKnowledgeFile(filePath, {
          target: this.botKnowledgeTarget(bot),
          confirmGlobal,
        });
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/knowledge/tree", (c) => {
      return c.json(this.knowledge.listKnowledgeTree());
    });

    app.get("/api/v1/knowledge/file", async (c) => {
      const filePath = c.req.query("path") ?? "";
      try {
        const res = await this.knowledge.readKnowledgeFile(filePath);
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.put("/api/v1/knowledge/file", async (c) => {
      try {
        const body = KnowledgeFileWriteInputSchema.parse(await c.req.json());
        const res = await this.knowledge.writeKnowledgeFile(body.path, body.content, {
          commitMessage: body.commitMessage,
          confirmGlobal: body.confirmGlobal,
        });
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.delete("/api/v1/knowledge/file", async (c) => {
      const filePath = c.req.query("path") ?? "";
      const confirmGlobal = c.req.query("confirmGlobal") === "true";
      try {
        const res = await this.knowledge.deleteKnowledgeFile(filePath, { confirmGlobal });
        return c.json(res);
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/knowledge/revert", async (c) => {
      try {
        const body = (await c.req.json()) as { commitOid?: string };
        const commitOid = await this.knowledge.revertCommit(String(body.commitOid ?? ""));
        return c.json({ ok: true, commitOid });
      } catch (err) {
        const mapped = handleKnowledgeError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    const buildProjectsPayload = () => {
      const nodesById = new Map(this.orchestrator.listNodes().map((n) => [n.id, n]));
      const sessions = this.orchestrator.listSessions();
      return this.orchestrator.listProjects().map((proj) => {
        const node = nodesById.get(proj.nodeId);
        const projSessions = sessions.filter((s) => s.projectId === proj.id && s.status !== "closed");
        return {
          ...proj,
          nodeName: node?.name ?? proj.nodeId,
          nodePlatform: node?.platform ?? "linux",
          nodeOnline: node?.status === "online",
          activeSessionCount: projSessions.length,
        };
      });
    };

    // Unified "Needs You" Inbox (L2 approvals + pending decisions + knowledge drafts + browser takeovers + offline nodes + non-dismissed failed jobs)
    const buildInboxPayload = () => {
      const pendingApprovals = this.orchestrator.listPendingApprovals(100);
      const pendingDecisions = this.orchestrator
        .listPendingDecisions({ limit: 100 })
        .map((d) => this.enrichDecisionRequest(d));
      const pendingDrafts = this.orchestrator
        .listSkillDrafts("proposed")
        .map((d) => this.enrichDraftWithSourceBot(d));
      const pendingTakeovers = this.orchestrator
        .listPendingBrowserTakeovers()
        .map((t) => this.enrichBrowserTakeover(t));
      const offlineNodes = this.orchestrator.listOfflineNodesForInbox();
      const failedJobs = this.orchestrator.listActiveFailedJobs(200);
      return {
        generatedAt: Date.now(),
        pendingApprovals,
        pendingDecisions,
        pendingDrafts,
        pendingTakeovers,
        offlineNodes,
        failedJobs,
        totalCount:
          pendingApprovals.length +
          pendingDecisions.length +
          pendingDrafts.length +
          pendingTakeovers.length +
          offlineNodes.length +
          failedJobs.length,
      };
    };

    // Single-RTT Hub bootstrap payload for instant multi-Hub switching & cold boot
    app.get("/api/v1/bootstrap", (c) => {
      const nodes = this.orchestrator.listNodes();
      const bots = this.orchestrator.listBots();
      const sessions = this.orchestrator
        .listSessions()
        .map((s) => this.mergeLiveSessionUsage(s));
      const nodesById = new Map(nodes.map((n) => [n.id, n]));
      const projects = this.orchestrator.listProjects().map((proj) => {
        const node = nodesById.get(proj.nodeId);
        const projSessions = sessions.filter((s) => s.projectId === proj.id && s.status !== "closed");
        return {
          ...proj,
          nodeName: node?.name ?? proj.nodeId,
          nodePlatform: node?.platform ?? "linux",
          nodeOnline: node?.status === "online",
          activeSessionCount: projSessions.length,
        };
      });
      const workstreams = this.orchestrator.listWorkstreams({ status: "all" });
      const inbox = buildInboxPayload();
      return c.json({
        authenticated: true,
        nodes,
        bots,
        sessions,
        projects,
        workstreams,
        inbox,
      });
    });

    app.get("/api/v1/inbox", (c) => c.json(buildInboxPayload()));
    app.get("/api/v1/needs-you", (c) => c.json(buildInboxPayload()));

    // Structured Decision Cards API (`nous_ask_decision`)
    app.get("/api/v1/decisions", (c) => {
      try {
        const rawStatus = c.req.query("status")?.trim();
        const status = (rawStatus && rawStatus.length > 0 ? rawStatus : "all") as
          | DecisionStatus
          | "all";
        const sessionId = c.req.query("sessionId")?.trim() || undefined;
        const botId = c.req.query("botId")?.trim() || undefined;
        const rawLimit = c.req.query("limit");
        const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
        const decisions = this.orchestrator
          .listDecisionRequests({ status, sessionId, botId, limit })
          .map((d) => this.enrichDecisionRequest(d));
        return c.json({ decisions });
      } catch (err) {
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.get("/api/v1/decisions/:id", (c) => {
      const dec = this.orchestrator.getDecisionRequest(c.req.param("id"));
      if (!dec) {
        return c.json(
          { error: "DECISION_NOT_FOUND", message: `Unknown decision request: ${c.req.param("id")}` },
          404,
        );
      }
      return c.json({ decision: this.enrichDecisionRequest(dec) });
    });

    app.post("/api/v1/decisions/:id/answer", async (c) => {
      try {
        const decisionId = c.req.param("id");
        const raw = (await c.req.json().catch(() => ({}))) as unknown;
        const parsed = DecisionAnswerInputSchema.parse(raw ?? {});
        const resolved = this.orchestrator.answerDecisionRequest(decisionId, {
          selectedOptionIds: parsed.selectedOptionIds,
          customText: parsed.customText,
          answeredBy: parsed.answeredBy ?? "owner",
        });
        this.broadcastDecisionsUpdated("answered", resolved.decision);
        let resumed = false;
        if (resolved.shouldResume) {
          resumed = await this.dispatchPendingDecisionResumes(resolved.decision.sessionId);
        }
        return c.json({
          ok: true,
          decision: this.enrichDecisionRequest(resolved.decision),
          resumed,
          ...(resolved.supersededReason ? { supersededReason: resolved.supersededReason } : {}),
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "DECISION_NOT_FOUND"
              ? 404
              : err.code === "DECISION_ALREADY_RESOLVED"
                ? 409
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/decisions/:id/dismiss", async (c) => {
      try {
        const decisionId = c.req.param("id");
        const raw = (await c.req.json().catch(() => ({}))) as unknown;
        const parsed = DecisionDismissInputSchema.parse(raw ?? {});
        const dismissed = this.orchestrator.dismissDecisionRequest(decisionId, {
          dismissedBy: parsed.dismissedBy ?? "owner",
          reason: parsed.reason,
        });
        this.broadcastDecisionsUpdated("dismissed", dismissed);
        return c.json({
          ok: true,
          decision: this.enrichDecisionRequest(dismissed),
          resumed: false,
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "DECISION_NOT_FOUND"
              ? 404
              : err.code === "DECISION_ALREADY_RESOLVED"
                ? 409
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/jobs/dismiss-failed", async (c) => {
      try {
        const raw = (await c.req.json().catch(() => ({}))) as unknown;
        const parsed = DismissFailedJobsBodySchema.parse(raw ?? {});
        const dismissedCount = this.orchestrator.dismissFailedJobs(parsed.jobIds);
        this.broadcastUi({
          scope: "durable",
          event: {
            kind: "jobs_updated",
            payload: {
              action: "dismiss_failed",
              dismissedCount,
              ...(parsed.jobIds ? { jobIds: parsed.jobIds } : {}),
            },
            createdAt: Date.now(),
          },
        });
        return c.json({ ok: true, dismissedCount });
      } catch (err) {
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/jobs/:id/dismiss", (c) => {
      const jobId = c.req.param("id");
      const dismissed = this.orchestrator.dismissJob(jobId);
      if (!dismissed) {
        return c.json({ error: "JOB_NOT_FOUND", message: `Unknown job: ${jobId}` }, 404);
      }
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "jobs_updated",
          payload: { action: "dismiss", jobId },
          createdAt: Date.now(),
        },
      });
      return c.json({ ok: true, jobId, dismissed: true });
    });

    app.post("/api/v1/jobs/:id/retry", async (c) => {
      try {
        const jobId = c.req.param("id");
        const job = this.orchestrator.getJob(jobId);
        if (!job) {
          return c.json({ error: "JOB_NOT_FOUND", message: `Unknown job: ${jobId}` }, 404);
        }

        // If this failed job came from a scheduled cron job that still exists, re-run it cleanly.
        if (job.cronJobId) {
          const cronJob = this.orchestrator.getCronJob(job.cronJobId);
          if (cronJob && cronJob.kind === "turn" && cronJob.prompt) {
            const cronRes = await this.executeCronJob(cronJob, new Date(), { manual: true });
            return c.json({
              ok: true,
              jobId,
              sessionId: cronRes.sessionId ?? job.sessionId,
              runId: cronRes.runId,
              retriedVia: "cron",
            });
          }
        }

        const session = this.orchestrator.getSession(job.sessionId);
        if (!session || session.archived || session.status === "closed") {
          return c.json(
            {
              error: "SESSION_NOT_FOUND",
              message: `Session "${job.sessionId}" is archived, closed, or no longer exists`,
            },
            404,
          );
        }
        if (session.status === "running" || session.status === "checkpointing") {
          return c.json(
            {
              error: "SESSION_BUSY",
              message: `Session "${session.id}" is currently ${session.status}; wait for it to finish before retrying`,
            },
            409,
          );
        }
        const bot = this.orchestrator.getBot(session.botId);
        if (!bot) {
          return c.json({ error: "BOT_NOT_FOUND", message: `Unknown bot: ${session.botId}` }, 404);
        }

        const recentEvents = this.orchestrator.listSessionEvents(session.id, 100);
        let lastUserPrompt: string | null = null;
        let lastArtifacts: unknown[] | undefined;
        for (let i = recentEvents.length - 1; i >= 0; i--) {
          const ev = recentEvents[i];
          if (ev && (ev.kind === "user_msg" || ev.kind === "child_report")) {
            const payload =
              ev.payload && typeof ev.payload === "object" && !Array.isArray(ev.payload)
                ? (ev.payload as Record<string, unknown>)
                : null;
            const rawText =
              typeof payload?.text === "string"
                ? payload.text
                : typeof payload?.userPrompt === "string"
                  ? payload.userPrompt
                  : "";
            if (rawText.trim().length > 0) {
              lastUserPrompt = rawText;
              if (Array.isArray(payload?.artifacts) && payload.artifacts.length > 0) {
                lastArtifacts = payload.artifacts;
              }
              break;
            }
          }
        }

        if (!lastUserPrompt) {
          return c.json(
            {
              error: "NO_RETRYABLE_PROMPT",
              message: "Could not locate the failed turn's original prompt in session history",
            },
            400,
          );
        }

        const effectiveCwd =
          this.sessionLastCwd.get(session.id) ?? session.worktreePath ?? bot.homeDir;
        const receipt = await this.submitTurnWithBriefRefreshAsync({
          callerId: "needs-you-retry",
          requestId: `retry_${jobId}_${randomUUID().slice(0, 8)}`,
          sessionId: session.id,
          userPrompt: lastUserPrompt,
          cwd: effectiveCwd,
          ...(job.cronJobId ? { cronJobId: job.cronJobId } : {}),
          ...(lastArtifacts ? { artifacts: lastArtifacts } : {}),
          useSandbox: this.defaultUseSandbox,
        });

        return c.json({
          ok: true,
          jobId,
          sessionId: receipt.sessionId,
          runId: receipt.runId,
          retriedVia: "session",
        });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 409);
        }
        throw err;
      }
    });

    const listDraftsHandler = (status?: SkillDraft["status"]) => ({
      drafts: this.orchestrator
        .listSkillDrafts(status)
        .map((d) => this.enrichDraftWithSourceBot(d)),
    });

    app.get("/api/v1/drafts", (c) => {
      const status = c.req.query("status") as SkillDraft["status"] | undefined;
      return c.json(listDraftsHandler(status));
    });
    app.get("/api/v1/knowledge/drafts", (c) => {
      const status = c.req.query("status") as SkillDraft["status"] | undefined;
      return c.json(listDraftsHandler(status));
    });

    const createDraftFromBody = (raw: Record<string, unknown>) => {
      const kind: SkillDraft["kind"] =
        raw.kind === "invariant" || raw.kind === "bot_blueprint" ? raw.kind : "skill";
      const title = typeof raw.title === "string" ? raw.title.trim() : "";
      const contentMd = typeof raw.contentMd === "string" ? raw.contentMd : "";
      if (!title || !contentMd.trim()) {
        throw new GuardrailError("VALIDATION_ERROR", "title and contentMd are required");
      }
      assertNoSecrets(title);
      assertNoSecrets(contentMd);
      const sourceSession =
        typeof raw.sourceSession === "string" && raw.sourceSession.trim()
          ? raw.sourceSession.trim()
          : typeof raw.sourceSessionId === "string" && raw.sourceSessionId.trim()
            ? raw.sourceSessionId.trim()
            : "workstream";
      const draft = this.orchestrator.createSkillDraft({
        kind,
        sourceSession,
        title,
        contentMd,
      });
      this.broadcastUi({
        scope: "durable",
        event: {
          kind: "draft_proposed",
          payload: { draftId: draft.id, title: draft.title },
          createdAt: Date.now(),
        },
      });
      return this.enrichDraftWithSourceBot(draft);
    };

    for (const draftPath of ["/api/v1/drafts", "/api/v1/knowledge/drafts"] as const) {
      app.post(draftPath, async (c) => {
        try {
          const raw = (await c.req.json()) as Record<string, unknown>;
          const draft = createDraftFromBody(raw);
          return c.json({ draft }, 201);
        } catch (err) {
          if (err instanceof KnowledgeGuardError || err instanceof GuardrailError) {
            return c.json({ error: err.code, message: err.message }, 400);
          }
          if (err instanceof SyntaxError) {
            return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
          }
          throw err;
        }
      });
    }

    app.post("/api/v1/drafts/:id/review", async (c) => {
      const draftId = c.req.param("id");
      let body: {
        approve: boolean;
        scope?: unknown;
        removeInvariantIds?: string[];
      };
      try {
        body = (await c.req.json()) as typeof body;
      } catch (err) {
        if (err instanceof SyntaxError) {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
      let scope: DraftApprovalScope | undefined;
      if (body.scope !== undefined) {
        const parsedScope = DraftApprovalScopeSchema.safeParse(body.scope);
        if (!parsedScope.success) {
          return c.json(
            { error: "VALIDATION_ERROR", message: parsedScope.error.message },
            400,
          );
        }
        scope = parsedScope.data;
      }
      const res = await this.reviewAndApplySkillDraft({
        draftId,
        approve: Boolean(body.approve),
        scope,
        removeInvariantIds: body.removeInvariantIds,
      });
      if (res.status === "not_found") return c.json(res, 404);
      if (res.status === "validation_failed") return c.json(res, 400);
      return c.json(res);
    });

    // Hub Cron & One-Shot Wakeup API
    app.get("/api/v1/cron", (c) => {
      const modeParam = c.req.query("mode")?.trim() || c.req.query("scheduleMode")?.trim();
      const scheduleMode: CronScheduleMode | undefined =
        modeParam === "once" || modeParam === "recurring" ? modeParam : undefined;
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const botId = c.req.query("botId")?.trim() || undefined;
      const activeOnlyParam = c.req.query("activeOnly");
      const activeOnly = activeOnlyParam === "true" || activeOnlyParam === "1";
      const hasFilter = Boolean(scheduleMode || sessionId || botId || activeOnly);
      return c.json({
        jobs: this.orchestrator.listCronJobs(
          hasFilter ? { scheduleMode, sessionId, botId, activeOnly } : undefined,
        ),
      });
    });

    app.post("/api/v1/cron", async (c) => {
      try {
        const raw = (await c.req.json()) as Record<string, unknown>;
        const scheduleMode = (raw.scheduleMode ?? raw.mode ?? "recurring") as CronScheduleMode;
        let resolvedRunAt: number | undefined;
        if (typeof raw.runAt === "number" && Number.isFinite(raw.runAt)) {
          resolvedRunAt = Math.trunc(raw.runAt);
        } else if (typeof raw.runAt === "string" && raw.runAt.trim()) {
          const parsedMs = Date.parse(raw.runAt.trim());
          if (!Number.isFinite(parsedMs)) {
            return c.json(
              { error: "INVALID_RUN_AT", message: `Invalid ISO-8601 runAt timestamp: "${raw.runAt}"` },
              400,
            );
          }
          resolvedRunAt = parsedMs;
        } else if (typeof raw.delaySeconds === "number" && Number.isFinite(raw.delaySeconds)) {
          if (raw.delaySeconds < 1 || raw.delaySeconds > 604_800) {
            return c.json(
              { error: "INVALID_DELAY_SECONDS", message: "delaySeconds must be between 1 and 604800" },
              400,
            );
          }
          resolvedRunAt = Date.now() + Math.round(raw.delaySeconds * 1000);
        }
        const job = this.orchestrator.createCronJob({
          ...(typeof raw.id === "string" ? { id: raw.id } : {}),
          name: String(raw.name ?? (scheduleMode === "once" ? "Scheduled wakeup" : "")),
          scheduleMode,
          cronExpr: typeof raw.cronExpr === "string" ? raw.cronExpr : "",
          ...(typeof raw.timezone === "string" ? { timezone: raw.timezone } : {}),
          ...(resolvedRunAt !== undefined ? { runAt: resolvedRunAt } : {}),
          ...(typeof raw.autoDelete === "boolean" ? { autoDelete: raw.autoDelete } : {}),
          kind:
            raw.kind === "turn" || raw.kind === "compaction" || raw.kind === "webhook_ping"
              ? raw.kind
              : "turn",
          ...(typeof raw.botId === "string" ? { botId: raw.botId } : {}),
          ...(typeof raw.sessionId === "string" ? { sessionId: raw.sessionId } : {}),
          ...(typeof raw.cwd === "string" ? { cwd: raw.cwd } : {}),
          ...(typeof raw.prompt === "string" ? { prompt: raw.prompt } : {}),
          ...(typeof raw.enabled === "boolean" ? { enabled: raw.enabled } : {}),
        });
        return c.json({ job }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.patch("/api/v1/cron/:id", async (c) => {
      try {
        const id = c.req.param("id");
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["updateCronJob"]>[1];
        const job = this.orchestrator.updateCronJob(id, body);
        if (!job) {
          return c.json({ error: "CRON_NOT_FOUND", message: `Unknown cron job: ${id}` }, 404);
        }
        return c.json({ job });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/cron/:id/run", async (c) => {
      const id = c.req.param("id");
      const job = this.orchestrator.getCronJob(id);
      if (!job) {
        return c.json({ error: "CRON_NOT_FOUND", message: `Unknown cron job: ${id}` }, 404);
      }
      const now = new Date();
      this.orchestrator.markCronJobRan(job.id, now.getTime());
      const runInfo = await this.executeCronJob(job, now, { manual: true });
      return c.json({
        ok: true,
        job: this.orchestrator.getCronJob(id),
        ...runInfo,
      });
    });

    app.post("/api/v1/cron/tick", async (c) => {
      const triggered = await this.cron.tick(new Date());
      return c.json({ triggered });
    });

    app.delete("/api/v1/cron/:id", (c) => {
      const ok = this.orchestrator.deleteCronJob(c.req.param("id"));
      return c.json({ deleted: ok });
    });

    app.get("/api/v1/providers/models", (c) => {
      return c.json({ providers: this.buildProviderModelCatalog() });
    });

    app.get("/api/v1/updates/latest", async (c) => {
      const force = c.req.query("force") === "1" || c.req.query("force") === "true";
      let endpointUrl: string | null = null;
      try {
        endpointUrl = parseSafeUpdateEndpointUrl(c.req.query("endpoint"));
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
      try {
        const latest = await this.fetchLatestUpdateManifest(force, endpointUrl);
        return c.json({
          ...latest,
          available: compareSemver(latest.version, HUB_VERSION) > 0,
          checkFailed: false,
          currentVersion: HUB_VERSION,
          latestVersion: latest.version,
        });
      } catch (err) {
        if (err instanceof GuardrailError && err.code === "INVALID_UPDATER_ENDPOINT") {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        return c.json(
          {
            available: false,
            checkFailed: true,
            reason: "offline_or_unreachable",
            currentVersion: HUB_VERSION,
            latestVersion: null,
            message: err instanceof Error ? err.message : String(err),
          },
          200,
        );
      }
    });

    app.post("/api/v1/nodes/:nodeId/exec", async (c) => {
      const nodeId = c.req.param("nodeId");
      const raw = (await c.req.json()) as Record<string, unknown>;
      const body = HostExecParamsSchema.parse({
        execId: `exec_${randomUUID().slice(0, 8)}`,
        ...raw,
        useSandbox: typeof raw.useSandbox === "boolean" ? raw.useSandbox : this.defaultUseSandbox,
      });
      const result = await this.callNodeRpc(nodeId, "host.exec", body, {
        priority: "normal",
        timeoutMs: body.timeoutMs + 5000,
      });
      return c.json(result);
    });

    app.get("/api/v1/search", (c) => {
      const q = c.req.query("q") ?? "";
      const limit = Number(c.req.query("limit") ?? 20);
      const rawBotId = c.req.query("botId")?.trim() || undefined;
      const botId = rawBotId
        ? (this.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
        : undefined;
      const workstreamId = c.req.query("workstreamId")?.trim() || undefined;
      const includeArchivedParam = c.req.query("includeArchived");
      const includeArchived =
        includeArchivedParam === "false" || includeArchivedParam === "0"
          ? false
          : includeArchivedParam === "true" || includeArchivedParam === "1"
            ? true
            : undefined;
      return c.json({
        hits: this.orchestrator.searchHistory(q, limit, {
          ...(botId ? { botId } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(includeArchived !== undefined ? { includeArchived } : {}),
        }),
      });
    });

    app.post("/api/v1/artifacts", async (c) => {
      const maxBytes = this.maxArtifactUploadBytes;
      const rawContentLength = c.req.header("content-length");
      if (rawContentLength !== undefined) {
        const declaredLen = Number(rawContentLength);
        if (Number.isFinite(declaredLen) && declaredLen > maxBytes) {
          return c.json(
            {
              error: "PAYLOAD_TOO_LARGE",
              message: `Artifact upload exceeds maximum allowed size of ${maxBytes} bytes`,
              maxBytes,
            },
            413,
          );
        }
      }

      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      const bodyStream = c.req.raw.body;
      if (bodyStream) {
        const reader = bodyStream.getReader();
        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) break;
            if (!value) continue;
            totalBytes += value.byteLength;
            if (totalBytes > maxBytes) {
              await reader.cancel().catch(() => undefined);
              return c.json(
                {
                  error: "PAYLOAD_TOO_LARGE",
                  message: `Artifact upload exceeds maximum allowed size of ${maxBytes} bytes`,
                  maxBytes,
                },
                413,
              );
            }
            chunks.push(value);
          }
        } finally {
          reader.releaseLock();
        }
      }
      const buf = chunks.length > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);

      const mimeType = c.req.header("content-type") ?? "application/octet-stream";
      const sessionId = c.req.header("x-session-id");
      const meta = this.artifacts.put({ data: buf, mimeType, sessionId });
      const token = this.artifacts.signToken(meta.id);
      const reqBaseUrl = this.resolveRequestBaseUrl({
        host: c.req.header("host"),
        xForwardedProto: c.req.header("x-forwarded-proto"),
      });
      return c.json(
        {
          artifact: meta,
          token,
          downloadUrl: `${reqBaseUrl}/api/v1/artifacts/${meta.id}?token=${token}`,
        },
        201,
      );
    });

    app.get("/api/v1/artifacts/:id", (c) => {
      const id = c.req.param("id");
      const token = c.req.query("token") ?? "";
      if (!this.artifacts.verifyToken(id, token)) {
        return c.json({ error: "UNAUTHORIZED" }, 401);
      }
      const found = this.artifacts.readBytes(id);
      if (!found) return c.json({ error: "NOT_FOUND" }, 404);

      // [BE-P0-4] Anti-XSS / Anti-SVG artifact serving:
      // Always enforce nosniff + zero-script sandbox CSP; allow `inline` ONLY for raster image whitelist.
      const baseMime = normalizeMimeBase(found.meta.mimeType);
      const isInlineSafeImage = INLINE_SAFE_ARTIFACT_MIMES.has(baseMime);
      const safeFallbackName = sanitizeDownloadFilename(found.meta.id, "artifact") + ".bin";
      const safeDownloadName = sanitizeDownloadFilename(c.req.query("filename"), safeFallbackName);

      const headers: Record<string, string> = {
        "x-content-type-options": "nosniff",
        "content-security-policy": "default-src 'none'; sandbox",
        "content-type": isInlineSafeImage ? baseMime : "application/octet-stream",
        "content-disposition": isInlineSafeImage
          ? "inline"
          : `attachment; filename="${safeDownloadName}"`,
      };

      return new Response(new Uint8Array(found.data), {
        status: 200,
        headers,
      });
    });

    // ---------- Phase 3 & v0.7.2: Native Observatory & Full-Tree Task Traces ----------

    app.get("/api/v1/traces/:rootSessionId", (c) => {
      try {
        const rootSessionId = c.req.param("rootSessionId");
        return c.json(
          this.redactTaskTraceContinuityBriefs(this.orchestrator.getTaskTrace(rootSessionId)),
        );
      } catch (err) {
        if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
          return c.json({ error: err.code, message: err.message }, 404);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.get("/api/v1/observatory", (c) => {
      try {
        const { range, rangeHours } = parseObservatoryQuery(
          c.req.query("range"),
          c.req.query("rangeHours"),
        );
        const rawBotId = c.req.query("botId")?.trim() || undefined;
        const botId = rawBotId
          ? (this.orchestrator.getBotByNameOrId(rawBotId)?.id ?? rawBotId)
          : undefined;
        return c.json(
          this.orchestrator.getObservatoryOverview({
            ...(range ? { range } : {}),
            ...(rangeHours !== undefined ? { rangeHours } : {}),
            ...(botId ? { botId } : {}),
          }),
        );
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/observatory/compact", async (c) => {
      const body = (await c.req.json().catch(() => ({}))) as { olderThanDays?: number };
      const days = typeof body.olderThanDays === "number" ? body.olderThanDays : 30;
      const compacted = this.orchestrator.compactColdToolResults(days * 24 * 60 * 60 * 1000);
      return c.json({ compacted, olderThanDays: days });
    });

    // ---------- Phase 3: Turn Diff & Edit-from-Here Time Machine ----------

    app.get("/api/v1/sessions/:id/checkpoints", async (c) => {
      const sessionId = c.req.param("id");
      const sess = this.orchestrator.getSession(sessionId);
      if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
      const worktreePath = c.req.query("worktreePath") || sess.worktreePath || undefined;
      if (worktreePath && this.isNodeConnected(sess.nodeId)) {
        const res = await this.callNodeRpc(
          sess.nodeId,
          "worktree.checkpoints",
          { sessionId, worktreePath },
          { priority: "normal", timeoutMs: 15_000 },
        );
        return c.json(res);
      }
      const events = this.orchestrator
        .listSessionEvents(sessionId, { tail: 500 })
        .filter((e) => e.kind === "checkpoint")
        .map((e) => e.payload);
      return c.json({ checkpoints: events });
    });

    app.get("/api/v1/sessions/:id/diff", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const sess = this.orchestrator.getSession(sessionId);
        if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
        const worktreePath = (c.req.query("worktreePath") || sess.worktreePath || "").trim();
        const modeParam = c.req.query("mode");
        const baseParam = c.req.query("base") ?? c.req.query("baseRef") ?? undefined;
        const fromRef = c.req.query("from") ?? "";
        const toRef = c.req.query("to") ?? "";
        if (!worktreePath) {
          return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
        }
        const node = this.orchestrator.getNode(sess.nodeId);
        if (node) {
          if (
            !isPathPlatformCompatible(node.platform, worktreePath) ||
            (node.allowedRoots.length > 0 &&
              !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
          ) {
            return c.json(
              {
                error: "PATH_OUTSIDE_ALLOWED_ROOTS",
                message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
              },
              400,
            );
          }
        }
        if (modeParam || toRef === "WORKING_TREE") {
          const mode = modeParam
            ? WorktreeLiveDiffModeSchema.parse(modeParam)
            : fromRef && fromRef !== "HEAD"
              ? "vs_base"
              : "working_tree";
          const rawBaseRef = baseParam || (mode === "vs_base" && fromRef ? fromRef : undefined);
          const baseRef =
            rawBaseRef !== undefined && rawBaseRef !== ""
              ? assertSafeGitRef(rawBaseRef, "baseRef")
              : undefined;
          const res = await this.callNodeRpc<WorktreeLiveDiffResult>(
            sess.nodeId,
            "worktree.live_diff",
            { worktreePath, mode, ...(baseRef ? { baseRef } : {}) },
            { priority: "normal", timeoutMs: 20_000 },
          );
          return c.json({
            ...res,
            ...(res.mergeBaseOid !== undefined ? { mergeBaseOid: res.mergeBaseOid } : {}),
          });
        }
        if (!fromRef || !toRef) {
          return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
        }
        const safeFromRef = assertSafeGitRef(fromRef, "fromRef");
        const safeToRef = assertSafeGitRef(toRef, "toRef");
        const res = await this.callNodeRpc(
          sess.nodeId,
          "worktree.diff",
          { worktreePath, fromRef: safeFromRef, toRef: safeToRef },
          { priority: "normal", timeoutMs: 15_000 },
        );
        return c.json(res);
      } catch (err) {
        const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/rollback", async (c) => {
      try {
        const sessionId = c.req.param("id");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = RollbackSessionRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;

        // Pre-validate session & targetTurn BEFORE any external disk or Node RPC mutation
        const sess = this.orchestrator.assertCanRollback(sessionId, body.targetTurnIndex);
        const pendingApprovalsBefore = this.orchestrator
          .listPendingApprovals(200)
          .filter((a) => a.sessionId === sessionId);
        const pendingTakeoversBefore = this.orchestrator.listPendingBrowserTakeovers({ sessionId });

        const worktreePath = (body.worktreePath ?? sess.worktreePath ?? "").trim();
        const chatOnly = body.chatOnly === true;

        let restored: RollbackRestoreSummary;
        let appliedRefName: string | undefined;

        if (!worktreePath) {
          // Case 1: Non-worktree session
          if (!chatOnly && body.refName && body.refName !== "HEAD") {
            return c.json(
              {
                error: "MISSING_WORKTREE_PATH",
                message:
                  "worktreePath is required when restoring an explicit Git checkpoint ref (or pass chatOnly: true to roll back conversation only)",
              },
              400,
            );
          }
          restored = { skipped: true, reason: "no_worktree", restoredFiles: 0 };
          appliedRefName = undefined;
        } else if (chatOnly) {
          // Case 2: Worktree session with explicit chatOnly rollback
          restored = { skipped: true, reason: "chat_only", restoredFiles: 0 };
          appliedRefName = undefined;
        } else {
          // Case 3: Worktree session restoring workspace + conversation
          const node = this.orchestrator.getNode(sess.nodeId);
          if (node) {
            if (
              !isPathPlatformCompatible(node.platform, worktreePath) ||
              (node.allowedRoots.length > 0 &&
                !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
            ) {
              return c.json(
                {
                  error: "PATH_OUTSIDE_ALLOWED_ROOTS",
                  message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
                },
                400,
              );
            }
          }

          let effectiveRefName: string | undefined;
          if (body.refName) {
            effectiveRefName = assertSafeGitRef(body.refName, "refName");
          } else if (body.targetTurnIndex === 0) {
            effectiveRefName = "HEAD";
          } else {
            const cp = this.orchestrator.getLatestCheckpointForTurn(sessionId, body.targetTurnIndex);
            effectiveRefName = cp ? assertSafeGitRef(cp.refName, "refName") : undefined;
          }

          if (!effectiveRefName) {
            restored = { skipped: true, reason: "no_checkpoint_for_turn", restoredFiles: 0 };
            appliedRefName = undefined;
          } else {
            try {
              const rpcRes = await this.callNodeRpc<{
                restoredFiles?: number;
                removedExtraFiles?: string[];
                prunedCheckpoints?: number;
              }>(
                sess.nodeId,
                "worktree.restore",
                {
                  worktreePath,
                  refName: effectiveRefName,
                  sessionId,
                  pruneAfterTurn: body.targetTurnIndex,
                },
                { priority: "control", timeoutMs: 30_000 },
              );
              restored = {
                ...(rpcRes.restoredFiles !== undefined ? { restoredFiles: rpcRes.restoredFiles } : {}),
                ...(rpcRes.removedExtraFiles !== undefined
                  ? { removedExtraFiles: rpcRes.removedExtraFiles }
                  : {}),
                ...(rpcRes.prunedCheckpoints !== undefined
                  ? { prunedCheckpoints: rpcRes.prunedCheckpoints }
                  : {}),
              };
              appliedRefName = effectiveRefName;
            } catch (rpcErr) {
              const mapped = classifyNodeFsRpcError(rpcErr, { notFoundCode: "INVALID_WORKTREE_PATH" });
              if (mapped) {
                const hint =
                  "You can retry with chatOnly: true to roll back conversation state without restoring workspace files.";
                const message = mapped.body.message.includes("chatOnly")
                  ? mapped.body.message
                  : `${mapped.body.message} (${hint})`;
                return c.json({ error: mapped.body.error, message }, mapped.status);
              }
              throw rpcErr;
            }
          }
        }

        const prep = this.orchestrator.prepareRollback({
          sessionId,
          targetTurn: body.targetTurnIndex,
          supportsNativeRollback: body.supportsNativeRollback ?? false,
          ...(appliedRefName ? { refName: appliedRefName } : {}),
          ...(restored.reason ? { restoreSkippedReason: restored.reason } : {}),
          ...(restored.restoredFiles !== undefined ? { restoredFiles: restored.restoredFiles } : {}),
          ...(restored.removedExtraFiles !== undefined
            ? { removedExtraFiles: restored.removedExtraFiles }
            : {}),
        });

        if (pendingApprovalsBefore.length > 0) {
          this.broadcastUi({
            scope: "durable",
            event: {
              kind: "approvals_updated",
              sessionId,
              payload: {
                reason: "rollback",
                sessionId,
                cancelledApprovals: pendingApprovalsBefore.map((a) => a.approvalId),
              },
              createdAt: Date.now(),
            },
          });
        }

        const remainingOpenIds = new Set(
          this.orchestrator.listPendingBrowserTakeovers({ sessionId }).map((t) => t.id),
        );
        const supersededTakeovers = pendingTakeoversBefore.filter((t) => !remainingOpenIds.has(t.id));
        const runtimeChanged = this.cleanupSessionTakeoverRuntimeState(sessionId, {
          unpauseOnNode: true,
        });
        for (const superseded of supersededTakeovers) {
          this.releaseInteractiveProfileLockForTakeover(superseded);
          this.unpauseLease(superseded.leaseId, superseded.id, { notifyNode: true });
        }
        if (supersededTakeovers.length > 0 || runtimeChanged) {
          this.broadcastBrowserTakeoversUpdated("superseded", undefined, {
            reason: "rollback",
            sessionId,
            supersededTakeoverIds: supersededTakeovers.map((t) => t.id),
          });
        }

        return c.json({ ok: true, restored, rollback: prep });
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status = err.code === "SESSION_NOT_FOUND" ? 404 : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });

    // ---------- Projects / Git Repositories Registry ----------

    app.get("/api/v1/projects", (c) => {
      return c.json({ projects: buildProjectsPayload() });
    });

    app.post("/api/v1/projects", async (c) => {
      try {
        const parsed = ProjectCreateInputSchema.parse(await c.req.json());
        const node = this.orchestrator.getNode(parsed.nodeId);
        if (!node) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${parsed.nodeId}` }, 404);
        }
        if (!isUnderRemoteRoot(node.platform, parsed.repoPath, node.allowedRoots)) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Repository path "${parsed.repoPath}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
        if (this.isNodeConnected(node.id)) {
          try {
            await this.callNodeRpc(
              node.id,
              "worktree.list",
              { repoPath: parsed.repoPath },
              { priority: "normal", timeoutMs: 10_000 },
            );
          } catch (err) {
            return c.json(
              {
                error: "INVALID_GIT_REPO",
                message: `Failed to verify Git repository on node "${node.id}": ${err instanceof Error ? err.message : String(err)}`,
              },
              400,
            );
          }
        }
        const project = this.orchestrator.createProject(parsed);
        return c.json({ project }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.patch("/api/v1/projects/:id", async (c) => {
      try {
        const id = c.req.param("id");
        const patch = ProjectUpdateInputSchema.parse(await c.req.json());
        const project = this.orchestrator.updateProject(id, patch);
        if (!project) {
          return c.json({ error: "PROJECT_NOT_FOUND", message: `Unknown project: ${id}` }, 404);
        }
        return c.json({ project });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.delete("/api/v1/projects/:id", (c) => {
      const deleted = this.orchestrator.deleteProject(c.req.param("id"));
      if (!deleted) return c.json({ error: "PROJECT_NOT_FOUND" }, 404);
      return c.json({ deleted: true });
    });

    const mapWorkstreamRouteError = (err: unknown) => {
      if (err instanceof KnowledgeGuardError) {
        return { status: 400, body: { error: err.code, message: err.message } } as const;
      }
      if (err instanceof GuardrailError) {
        const status =
          err.code === "NODE_OFFLINE"
            ? 503
            : err.code === "NODE_NOT_FOUND"
              ? 404
              : 400;
        return { status, body: { error: err.code, message: err.message } } as const;
      }
      if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
        return { status: 400, body: { error: "VALIDATION_ERROR", message: err.message } } as const;
      }
      return null;
    };

    app.post("/api/v1/projects/:id/sessions", async (c) => {
      try {
        const projectId = c.req.param("id");
        const project = this.orchestrator.getProject(projectId);
        if (!project) {
          return c.json({ error: "PROJECT_NOT_FOUND", message: `Unknown project: ${projectId}` }, 404);
        }
        const node = this.orchestrator.getNode(project.nodeId);
        if (!node) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${project.nodeId}` }, 404);
        }
        const parsed = ProjectSessionCreateInputSchema.parse(await c.req.json().catch(() => ({})));
        if (parsed.workstreamId) {
          const ws = this.orchestrator.getWorkstream(parsed.workstreamId);
          if (!ws) {
            return c.json(
              { error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${parsed.workstreamId}` },
              404,
            );
          }
          if (ws.status === "archived") {
            return c.json(
              { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
              400,
            );
          }
        }
        const resolvedBot = parsed.botId
          ? this.orchestrator.getBotByNameOrId(parsed.botId)
          : (project.defaultBotId ? this.orchestrator.getBot(project.defaultBotId) : null) ??
            this.orchestrator.listBots().find((b) => b.defaultNodeId === project.nodeId) ??
            this.orchestrator.listBots()[0] ??
            null;
        if (!resolvedBot) {
          return c.json(
            {
              error: "BOT_NOT_FOUND",
              message: parsed.botId
                ? `Unknown bot: ${parsed.botId}`
                : "No bot configured for project session",
            },
            parsed.botId ? 404 : 400,
          );
        }

        const provisioned = await this.provisionProjectWorktree({
          project,
          mode: parsed.mode,
          workstreamId: parsed.workstreamId ?? null,
          branch: parsed.branch,
          baseRef: parsed.baseRef,
          worktreePath: parsed.worktreePath,
          titleHint: parsed.title ?? parsed.stageTag ?? "thread",
        });

        const session = this.orchestrator.createSession({
          botId: resolvedBot.id,
          nodeId: project.nodeId,
          projectId: project.id,
          workstreamId: parsed.workstreamId ?? null,
          stageTag: parsed.stageTag,
          contextMode: parsed.contextMode,
          worktreeId: provisioned.worktreeId,
          worktreePath: provisioned.worktreePath,
          branchName: provisioned.branchName,
          title: parsed.title ?? `${project.name} · ${provisioned.branchName}`,
          source: parsed.source ?? "desktop",
        });

        return c.json(
          {
            session,
            project,
            ...(provisioned.worktreeInfo ? { worktree: provisioned.worktreeInfo } : {}),
          },
          201,
        );
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    // ---------- Workstreams (Lifecycle Containers, On-Demand Docs, Archive & Cold Search) ----------

    app.get("/api/v1/workstreams", (c) => {
      const status = parseWorkstreamStatusFilter(c.req.query("status"));
      if (!status) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: `Invalid status query parameter: ${c.req.query("status")}`,
          },
          400,
        );
      }
      return c.json({ workstreams: this.orchestrator.listWorkstreams({ status }) });
    });

    app.post("/api/v1/workstreams", async (c) => {
      try {
        const parsed = WorkstreamCreateInputSchema.parse(await c.req.json());
        assertNoSecrets(parsed.title);
        if (parsed.briefMd) assertNoSecrets(parsed.briefMd);
        for (const tag of parsed.tags ?? []) {
          assertNoSecrets(tag);
        }
        const workstream = this.orchestrator.createWorkstream(parsed);
        this.broadcastWorkstreamUpdate(workstream.id, "created");
        return c.json({ workstream }, 201);
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    // MUST be registered BEFORE /api/v1/workstreams/:id
    app.get("/api/v1/workstreams/search", (c) => {
      const q = c.req.query("q") ?? "";
      const limit = Number(c.req.query("limit") ?? 20);
      const status = parseWorkstreamStatusFilter(c.req.query("status"));
      if (!status) {
        return c.json(
          {
            error: "VALIDATION_ERROR",
            message: `Invalid status query parameter: ${c.req.query("status")}`,
          },
          400,
        );
      }
      return c.json({ hits: this.orchestrator.searchWorkstreams(q, { limit, status }) });
    });

    app.get("/api/v1/workstreams/:id", (c) => {
      const id = c.req.param("id");
      const workstream = this.orchestrator.getWorkstream(id);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      return c.json({
        workstream,
        docs: this.orchestrator.listWorkstreamDocs(id),
        sessions: this.orchestrator
          .listSessionsByWorkstream(id)
          .map((s) => this.mergeLiveSessionUsage(s)),
        worktrees: this.orchestrator.listWorktrees({ workstreamId: id }),
      });
    });

    app.get("/api/v1/workstreams/:id/trace", (c) => {
      try {
        const id = c.req.param("id");
        return c.json(this.redactTaskTraceContinuityBriefs(this.orchestrator.getWorkstreamTrace(id)));
      } catch (err) {
        if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
          return c.json({ error: err.code, message: err.message }, 404);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.patch("/api/v1/workstreams/:id", async (c) => {
      try {
        const id = c.req.param("id");
        const existing = this.orchestrator.getWorkstream(id);
        if (!existing) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        if (existing.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${existing.title}" is archived` },
            400,
          );
        }
        const parsed = WorkstreamUpdateInputSchema.parse(await c.req.json());
        if (parsed.title !== undefined) assertNoSecrets(parsed.title);
        if (parsed.briefMd !== undefined) assertNoSecrets(parsed.briefMd);
        for (const tag of parsed.tags ?? []) {
          assertNoSecrets(tag);
        }
        const workstream = this.orchestrator.updateWorkstream(id, parsed);
        if (!workstream) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        this.broadcastWorkstreamUpdate(id, "updated");
        return c.json({ workstream });
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.delete("/api/v1/workstreams/:id", (c) => {
      const id = c.req.param("id");
      const deleted = this.orchestrator.deleteWorkstream(id);
      if (!deleted) {
        return c.json(
          { error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}`, deleted: false },
          404,
        );
      }
      this.broadcastWorkstreamUpdate(id, "deleted");
      return c.json({ deleted: true });
    });

    app.get("/api/v1/workstreams/:id/docs", (c) => {
      const id = c.req.param("id");
      if (!this.orchestrator.getWorkstream(id)) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      return c.json({ docs: this.orchestrator.listWorkstreamDocs(id) });
    });

    app.get("/api/v1/workstreams/:id/docs/:slug", (c) => {
      const id = c.req.param("id");
      const slug = c.req.param("slug");
      if (!this.orchestrator.getWorkstream(id)) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      const doc = this.orchestrator.getWorkstreamDoc(id, slug);
      if (!doc) {
        return c.json(
          { error: "WORKSTREAM_DOC_NOT_FOUND", message: `Unknown workstream doc: ${slug}` },
          404,
        );
      }
      return c.json({ doc });
    });

    app.put("/api/v1/workstreams/:id/docs/:slug", async (c) => {
      try {
        const id = c.req.param("id");
        const ws = this.orchestrator.getWorkstream(id);
        if (!ws) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        if (ws.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
            400,
          );
        }
        const slug = WorkstreamDocSlugSchema.parse(c.req.param("slug"));
        const body = WorkstreamDocUpsertInputSchema.parse(await c.req.json());
        assertNoSecrets(body.title);
        assertNoSecrets(body.contentMd);
        const existingDoc = this.orchestrator.getWorkstreamDoc(id, slug);
        const doc = this.orchestrator.upsertWorkstreamDoc(id, slug, {
          ...body,
          authorBotId:
            body.authorBotId !== undefined ? body.authorBotId : (existingDoc?.authorBotId ?? null),
        });
        this.broadcastWorkstreamUpdate(id, "doc_written", { slug });
        return c.json({ doc });
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.delete("/api/v1/workstreams/:id/docs/:slug", (c) => {
      try {
        const id = c.req.param("id");
        const slug = c.req.param("slug");
        const ws = this.orchestrator.getWorkstream(id);
        if (!ws) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        if (ws.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${ws.title}" is archived` },
            400,
          );
        }
        const deleted = this.orchestrator.deleteWorkstreamDoc(id, slug);
        if (!deleted) {
          return c.json(
            { error: "WORKSTREAM_DOC_NOT_FOUND", message: `Unknown workstream doc: ${slug}`, deleted: false },
            404,
          );
        }
        this.broadcastWorkstreamUpdate(id, "doc_deleted", { slug });
        return c.json({ deleted: true });
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/workstreams/:id/sessions/bind", async (c) => {
      try {
        const id = c.req.param("id");
        const workstream = this.orchestrator.getWorkstream(id);
        if (!workstream) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        if (workstream.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${workstream.title}" is archived` },
            400,
          );
        }
        const parsed = WorkstreamBindSessionBodySchema.parse(await c.req.json());
        const bindRes = this.orchestrator.bindSessionToWorkstream(parsed.sessionId, id, {
          includeSubtree: Boolean(parsed.includeSubtree),
        });
        this.broadcastWorkstreamUpdate(id, "sessions_bound", {
          updatedSessionIds: bindRes.updatedSessionIds,
        });
        return c.json({
          workstreamId: id,
          updatedSessionIds: bindRes.updatedSessionIds,
          session: this.orchestrator.getSession(parsed.sessionId),
        });
      } catch (err) {
        if (err instanceof GuardrailError && err.code.endsWith("_NOT_FOUND")) {
          return c.json({ error: err.code, message: err.message }, 404);
        }
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/workstreams/:id/sessions", async (c) => {
      try {
        const id = c.req.param("id");
        const workstream = this.orchestrator.getWorkstream(id);
        if (!workstream) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        if (workstream.status === "archived") {
          return c.json(
            { error: "WORKSTREAM_ARCHIVED", message: `Workstream "${workstream.title}" is archived` },
            400,
          );
        }

        const parsed = WorkstreamSessionCreateInputSchema.parse(await c.req.json().catch(() => ({})));
        let project: ProjectRecord | undefined;
        if (parsed.projectId) {
          const foundProj = this.resolveProjectByIdOrName(parsed.projectId);
          if (!foundProj) {
            return c.json(
              { error: "PROJECT_NOT_FOUND", message: `Unknown project: ${parsed.projectId}` },
              404,
            );
          }
          project = foundProj;
        }

        const resolvedBot = parsed.botId
          ? this.orchestrator.getBotByNameOrId(parsed.botId)
          : (project?.defaultBotId ? this.orchestrator.getBot(project.defaultBotId) : null) ??
            (workstream.coordinatorBotId ? this.orchestrator.getBot(workstream.coordinatorBotId) : null) ??
            (project
              ? this.orchestrator.listBots().find((b) => b.defaultNodeId === project.nodeId)
              : null) ??
            this.orchestrator.listBots()[0] ??
            null;
        if (!resolvedBot) {
          return c.json(
            {
              error: "BOT_NOT_FOUND",
              message: parsed.botId
                ? `Unknown bot: ${parsed.botId}`
                : "No bot configured for workstream session",
            },
            parsed.botId ? 404 : 400,
          );
        }

        if (project) {
          const mode = parsed.mode ?? (parsed.worktreePath ? "existing_worktree" : "new_worktree");
          const provisioned = await this.provisionProjectWorktree({
            project,
            mode,
            workstreamId: workstream.id,
            branch: parsed.branch,
            baseRef: parsed.baseRef,
            worktreePath: parsed.worktreePath,
            titleHint: parsed.title ?? parsed.stageTag ?? workstream.title,
          });
          const session = this.orchestrator.createSession({
            botId: resolvedBot.id,
            nodeId: project.nodeId,
            projectId: project.id,
            workstreamId: workstream.id,
            stageTag: parsed.stageTag,
            contextMode: parsed.contextMode ?? "standard",
            worktreeId: provisioned.worktreeId,
            worktreePath: provisioned.worktreePath,
            branchName: provisioned.branchName,
            title:
              parsed.title ??
              (parsed.stageTag
                ? `${workstream.title} · ${parsed.stageTag}`
                : `${project.name} · ${provisioned.branchName}`),
            source: parsed.source ?? "desktop",
          });
          this.broadcastWorkstreamUpdate(workstream.id, "session_created", {
            sessionId: session.id,
          });
          return c.json(
            {
              session,
              workstream,
              project,
              ...(provisioned.worktreeInfo ? { worktree: provisioned.worktreeInfo } : {}),
            },
            201,
          );
        }

        const session = this.orchestrator.createSession({
          botId: resolvedBot.id,
          nodeId: resolvedBot.defaultNodeId,
          workstreamId: workstream.id,
          stageTag: parsed.stageTag,
          contextMode: parsed.contextMode ?? "standard",
          ...(parsed.worktreePath ? { worktreePath: parsed.worktreePath } : {}),
          ...(parsed.branch ? { branchName: parsed.branch } : {}),
          title:
            parsed.title ??
            (parsed.stageTag
              ? `${workstream.title} · ${parsed.stageTag}`
              : `${workstream.title} · ${resolvedBot.name}`),
          source: parsed.source ?? "desktop",
        });
        this.broadcastWorkstreamUpdate(workstream.id, "session_created", {
          sessionId: session.id,
        });
        return c.json({ session, workstream }, 201);
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/workstreams/:id/generate-closure-summary", async (c) => {
      const id = c.req.param("id");
      const workstream = this.orchestrator.getWorkstream(id);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      const body = (await c.req.json().catch(() => ({}))) as { mode?: string };
      const mode = body.mode === "bot" ? "bot" : "deterministic";
      const report = this.buildWorkstreamClosureReport(workstream);
      if (mode === "deterministic") {
        return c.json({
          workstreamId: workstream.id,
          mode: "deterministic",
          usedBotCoordinator: false,
          fallbackReason: null,
          closureSummary: report.closureSummary,
          suggestedDrafts: report.suggestedDrafts,
          sources: report.sources,
          generatedAt: Date.now(),
        });
      }
      const synthesized = await this.runCoordinatorClosureSynthesis(workstream, report);
      return c.json({
        workstreamId: workstream.id,
        mode: "bot",
        usedBotCoordinator: synthesized.usedBotCoordinator,
        fallbackReason: synthesized.fallbackReason,
        ...(synthesized.note ? { note: synthesized.note } : {}),
        closureSummary: synthesized.closureSummary,
        suggestedDrafts: report.suggestedDrafts,
        sources: report.sources,
        generatedAt: Date.now(),
      });
    });

    app.get("/api/v1/workstreams/:id/archive-preview", async (c) => {
      const id = c.req.param("id");
      const workstream = this.orchestrator.getWorkstream(id);
      if (!workstream) {
        return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
      }
      const sessions = this.orchestrator.listSessionsByWorkstream(id);
      const docs = this.orchestrator.listWorkstreamDocs(id);
      const worktrees = this.orchestrator.listWorktrees({ workstreamId: id });
      const worktreeHealths = await Promise.all(
        worktrees.map((wt) => this.probeWorktreeHealth(wt)),
      );

      const activeSessionCount = sessions.filter((s) => !s.archived && s.status !== "closed").length;
      const runningSessionCount = sessions.filter(
        (s) => s.status === "running" || s.status === "awaiting_approval" || s.status === "checkpointing",
      ).length;

      const suggestedClosureSummary = this.buildSuggestedClosureSummary(
        workstream,
        docs,
        sessions,
        worktreeHealths,
      );

      const preview: WorkstreamArchivePreview = {
        workstream,
        activeSessionCount,
        runningSessionCount,
        totalSessionCount: sessions.length,
        worktrees: worktreeHealths,
        suggestedClosureSummary,
      };
      return c.json(preview);
    });

    app.post("/api/v1/workstreams/:id/archive", async (c) => {
      try {
        const id = c.req.param("id");
        const existing = this.orchestrator.getWorkstream(id);
        if (!existing) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        const parsed = WorkstreamArchiveInputSchema.parse(await c.req.json().catch(() => ({})));
        if (parsed.closureSummary !== undefined) {
          assertNoSecrets(parsed.closureSummary);
        }

        const archiveAffectedBatchParents: AffectedBatchParent[] = [];
        if (parsed.cancelRunningSessions) {
          const sessions = this.orchestrator.listSessionsByWorkstream(id);
          for (const s of sessions) {
            if (
              s.status === "running" ||
              s.status === "awaiting_approval" ||
              s.status === "checkpointing"
            ) {
              const active = this.orchestrator.getActiveRun(s.id);
              if (active && this.isNodeConnected(active.nodeId)) {
                this.sendNodeNotification(
                  active.nodeId,
                  "session.cancel",
                  {
                    sessionId: s.id,
                    runId: active.runId,
                    newGeneration: active.generation + 1,
                    reason: "workstream_archived",
                  },
                  "control",
                );
              }
              const cancelRes = this.orchestrator.cancelSessionTree(s.id, "workstream_archived");
              archiveAffectedBatchParents.push(...cancelRes.affectedBatchParents);
            }
          }
        }

        const worktrees = this.orchestrator.listWorktrees({ workstreamId: id });
        const wtById = new Map(worktrees.map((w) => [w.id, w]));
        const removeIds = [...new Set(parsed.removeWorktreeIds ?? [])];
        const forceIds = new Set(parsed.forceWorktreeIds ?? []);
        const removedWorktreeIds: string[] = [];
        const failedWorktrees: Array<{ worktreeId: string; worktreePath?: string; error: string }> = [];

        for (const wtId of removeIds) {
          const wt = wtById.get(wtId);
          if (!wt) {
            failedWorktrees.push({
              worktreeId: wtId,
              error: `Worktree ${wtId} is not linked to workstream ${id}`,
            });
            continue;
          }
          if (wt.status === "cleaned") {
            removedWorktreeIds.push(wt.id);
            continue;
          }

          const health = await this.probeWorktreeHealth(wt);
          const force = forceIds.has(wt.id);

          if (!health.nodeOnline) {
            failedWorktrees.push({
              worktreeId: wt.id,
              worktreePath: wt.worktreePath,
              error: `Node "${wt.nodeId}" is offline; cannot safely remove worktree.`,
            });
            continue;
          }

          if (!health.safeToRemove && !force) {
            failedWorktrees.push({
              worktreeId: wt.id,
              worktreePath: wt.worktreePath,
              error: `Refusing to remove unsafe worktree without forceWorktreeIds confirmation: ${health.warning ?? health.error ?? "dirty or unmerged"}`,
            });
            continue;
          }

          if (health.status?.exists === false) {
            await this.callNodeRpc(
              wt.nodeId,
              "worktree.remove",
              { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force: true },
              { priority: "normal", timeoutMs: 30_000 },
            ).catch(() => undefined);
            this.orchestrator.markWorktreeStatus(wt.id, "cleaned");
            removedWorktreeIds.push(wt.id);
            continue;
          }

          try {
            await this.callNodeRpc(
              wt.nodeId,
              "worktree.remove",
              { repoPath: wt.repoPath, worktreePath: wt.worktreePath, force },
              { priority: "normal", timeoutMs: 30_000 },
            );
            this.orchestrator.markWorktreeStatus(wt.id, "cleaned");
            removedWorktreeIds.push(wt.id);
          } catch (err) {
            failedWorktrees.push({
              worktreeId: wt.id,
              worktreePath: wt.worktreePath,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        const removedSet = new Set(removedWorktreeIds);
        for (const wt of worktrees) {
          if (!removedSet.has(wt.id) && wt.status === "active") {
            this.orchestrator.markWorktreeStatus(wt.id, "archived");
          }
        }

        const archived = this.orchestrator.archiveWorkstream(id, {
          closureSummary: parsed.closureSummary,
          closeSessions: parsed.closeSessions,
        });
        if (!archived) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }

        let takeoversChanged = false;
        for (const archivedSid of archived.archivedSessionIds) {
          this.reclaimSessionBrowserLeases(archivedSid);
          if (this.cleanupSessionTakeoverRuntimeState(archivedSid, { unpauseOnNode: false })) {
            takeoversChanged = true;
          }
        }
        if (takeoversChanged) {
          this.broadcastBrowserTakeoversUpdated("superseded", undefined, {
            reason: "workstream_archived",
            workstreamId: id,
            sessionIds: archived.archivedSessionIds,
          });
        }

        this.wakeAffectedBatchParents(archiveAffectedBatchParents);
        this.broadcastWorkstreamUpdate(id, "archived", {
          archivedSessionIds: archived.archivedSessionIds,
        });

        return c.json({
          workstream: archived.workstream,
          archivedSessionIds: archived.archivedSessionIds,
          removedWorktreeIds,
          failedWorktrees,
        });
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/workstreams/:id/reopen", async (c) => {
      try {
        const id = c.req.param("id");
        const body = (await c.req.json().catch(() => ({}))) as { restoreSessions?: boolean };
        const reopened = this.orchestrator.reopenWorkstream(id, {
          restoreSessions: Boolean(body.restoreSessions),
        });
        if (!reopened) {
          return c.json({ error: "WORKSTREAM_NOT_FOUND", message: `Unknown workstream: ${id}` }, 404);
        }
        // Re-activate preserved (non-cleaned) worktrees so follow-up bugfix sessions can reuse them
        for (const wt of this.orchestrator.listWorktrees({ workstreamId: id, status: "archived" })) {
          this.orchestrator.markWorktreeStatus(wt.id, "active");
        }
        this.broadcastWorkstreamUpdate(id, "reopened", {
          restoredSessionIds: reopened.restoredSessionIds,
        });
        return c.json(reopened);
      } catch (err) {
        const mapped = mapWorkstreamRouteError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    // ---------- Managed Git Worktrees & Repo Discovery (Node RPC Bridge) ----------

    app.post("/api/v1/nodes/:nodeId/worktrees", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = WorktreeCreateParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "worktree.create", body, {
        priority: "normal",
        timeoutMs: 120_000,
      });
      return c.json(res, 201);
    });

    app.get("/api/v1/nodes/:nodeId/worktrees", async (c) => {
      const nodeId = c.req.param("nodeId");
      const repoPath = c.req.query("repoPath") ?? "";
      const body = WorktreeListParamsSchema.parse({ repoPath });
      const res = await this.callNodeRpc(nodeId, "worktree.list", body, {
        priority: "normal",
        timeoutMs: 15_000,
      });
      return c.json(res);
    });

    app.get("/api/v1/nodes/:nodeId/worktrees/status", async (c) => {
      const nodeId = c.req.param("nodeId");
      const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
      if (!worktreePath) {
        return c.json({ error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" }, 400);
      }
      const repoPath = c.req.query("repoPath")?.trim() || undefined;
      const baseRef = c.req.query("baseRef")?.trim() || undefined;
      const res = await this.callNodeRpc(
        nodeId,
        "worktree.status",
        {
          worktreePath,
          ...(repoPath ? { repoPath } : {}),
          ...(baseRef ? { baseRef } : {}),
        },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    });

    app.get("/api/v1/nodes/:nodeId/worktrees/live-diff", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const node = this.orchestrator.getNode(nodeId);
        if (!node) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
        }
        const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
        if (!worktreePath) {
          return c.json({ error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" }, 400);
        }
        if (
          !isPathPlatformCompatible(node.platform, worktreePath) ||
          (node.allowedRoots.length > 0 &&
            !isUnderRemoteRoot(node.platform, worktreePath, node.allowedRoots))
        ) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Worktree path "${worktreePath}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
        const mode = WorktreeLiveDiffModeSchema.parse(c.req.query("mode") ?? "working_tree");
        const rawBase = c.req.query("base") ?? c.req.query("baseRef");
        const baseRef =
          rawBase !== undefined && rawBase !== ""
            ? assertSafeGitRef(rawBase, "baseRef")
            : undefined;
        const res = await this.callNodeRpc<WorktreeLiveDiffResult>(
          nodeId,
          "worktree.live_diff",
          { worktreePath, mode, ...(baseRef ? { baseRef } : {}) },
          { priority: "normal", timeoutMs: 20_000 },
        );
        return c.json({
          ...res,
          ...(res.mergeBaseOid !== undefined ? { mergeBaseOid: res.mergeBaseOid } : {}),
        });
      } catch (err) {
        const mapped = classifyNodeFsRpcError(err, { notFoundCode: "INVALID_WORKTREE_PATH" });
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/files/tree", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const node = this.orchestrator.getNode(nodeId);
        if (!node) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
        }
        const cwd = (c.req.query("cwd") ?? c.req.query("repoRoot") ?? "").trim();
        if (!cwd) {
          return c.json({ error: "MISSING_CWD", message: "cwd query parameter is required" }, 400);
        }
        if (hasGitPathSegment(cwd) || hasGitPathSegment(normalizeRemotePath(node.platform, cwd))) {
          return c.json(
            {
              error: "INVALID_PATH",
              message: `Directory "${cwd}" contains a disallowed .git path segment.`,
            },
            400,
          );
        }
        const rootCheck = this.resolveAllowedRepoFilesRoots(node, cwd);
        if (!rootCheck.allowed) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Directory "${cwd}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
        const relPath = (c.req.query("path") ?? c.req.query("relPath") ?? "").trim();
        const rawMaxEntries = c.req.query("maxEntries");
        const maxEntries =
          rawMaxEntries !== undefined && rawMaxEntries.trim() !== ""
            ? Number(rawMaxEntries)
            : undefined;
        const params = RepoListFilesParamsSchema.parse({
          repoRoot: cwd,
          relPath,
          ...(maxEntries !== undefined ? { maxEntries } : {}),
          ...(rootCheck.baseRoots ? { allowedBaseRoots: rootCheck.baseRoots } : {}),
        });
        const res = await this.callNodeRpc<RepoListFilesResult>(
          nodeId,
          "repo.list_files",
          params,
          { priority: "normal", timeoutMs: 15_000 },
        );
        return c.json(res);
      } catch (err) {
        const mapped = classifyNodeFsRpcError(err, { notFoundCode: "PATH_NOT_FOUND" });
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/files/content", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const node = this.orchestrator.getNode(nodeId);
        if (!node) {
          return c.json({ error: "NODE_NOT_FOUND", message: `Unknown node: ${nodeId}` }, 404);
        }
        const cwd = (c.req.query("cwd") ?? c.req.query("repoRoot") ?? "").trim();
        if (!cwd) {
          return c.json({ error: "MISSING_CWD", message: "cwd query parameter is required" }, 400);
        }
        if (hasGitPathSegment(cwd) || hasGitPathSegment(normalizeRemotePath(node.platform, cwd))) {
          return c.json(
            {
              error: "INVALID_PATH",
              message: `Directory "${cwd}" contains a disallowed .git path segment.`,
            },
            400,
          );
        }
        const rootCheck = this.resolveAllowedRepoFilesRoots(node, cwd);
        if (!rootCheck.allowed) {
          return c.json(
            {
              error: "PATH_OUTSIDE_ALLOWED_ROOTS",
              message: `Directory "${cwd}" is outside allowedRoots for node "${node.id}".`,
            },
            400,
          );
        }
        const relPath = (c.req.query("path") ?? c.req.query("relPath") ?? "").trim();
        if (!relPath) {
          return c.json({ error: "MISSING_PATH", message: "path query parameter is required" }, 400);
        }
        const rawMaxBytes = c.req.query("maxBytes");
        const maxBytes =
          rawMaxBytes !== undefined && rawMaxBytes.trim() !== "" ? Number(rawMaxBytes) : undefined;
        const params = RepoReadFileParamsSchema.parse({
          repoRoot: cwd,
          relPath,
          ...(maxBytes !== undefined ? { maxBytes } : {}),
          ...(rootCheck.baseRoots ? { allowedBaseRoots: rootCheck.baseRoots } : {}),
        });
        const res = await this.callNodeRpc<RepoReadFileResult>(
          nodeId,
          "repo.read_file",
          params,
          { priority: "normal", timeoutMs: 15_000 },
        );
        return c.json(res);
      } catch (err) {
        const mapped = classifyNodeFsRpcError(err, { notFoundCode: "PATH_NOT_FOUND" });
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/git-repos", async (c) => {
      const nodeId = c.req.param("nodeId");
      const rawDepth = c.req.query("maxDepth");
      const maxDepth = rawDepth !== undefined && Number.isFinite(Number(rawDepth)) ? Number(rawDepth) : 2;
      const res = await this.callNodeRpc(
        nodeId,
        "git.discover_repos",
        { maxDepth },
        { priority: "normal", timeoutMs: 20_000 },
      );
      return c.json(res);
    });

    app.delete("/api/v1/nodes/:nodeId/worktrees", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = WorktreeRemoveParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "worktree.remove", body, {
        priority: "normal",
        timeoutMs: 30_000,
      });
      return c.json(res);
    });

    // ---------- Phase 3: Live herdr-core PTY Terminal ----------

    app.get("/api/v1/nodes/:nodeId/pty", async (c) => {
      const nodeId = c.req.param("nodeId");
      const res = await this.callNodeRpc(nodeId, "pty.list", {}, { timeoutMs: 10_000 });
      return c.json(res);
    });

    app.post("/api/v1/nodes/:nodeId/pty/run", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = PtyRunParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "pty.run", body, { timeoutMs: 15_000 });
      return c.json(res, 201);
    });

    app.get("/api/v1/nodes/:nodeId/pty/:name/read", async (c) => {
      const nodeId = c.req.param("nodeId");
      const name = c.req.param("name");
      const lines = Number(c.req.query("lines") ?? 120);
      const res = await this.callNodeRpc(nodeId, "pty.read", { name, lines }, { timeoutMs: 10_000 });
      return c.json(res);
    });

    app.post("/api/v1/nodes/:nodeId/pty/:name/write", async (c) => {
      const nodeId = c.req.param("nodeId");
      const name = c.req.param("name");
      const raw = (await c.req.json()) as { text: string; enter?: boolean };
      const body = PtyWriteParamsSchema.parse({ name, text: raw.text, enter: raw.enter ?? true });
      const res = await this.callNodeRpc(nodeId, "pty.write", body, { priority: "control", timeoutMs: 10_000 });
      return c.json(res);
    });

    app.delete("/api/v1/nodes/:nodeId/pty/:name", async (c) => {
      const nodeId = c.req.param("nodeId");
      const name = c.req.param("name");
      const res = await this.callNodeRpc(nodeId, "pty.kill", { name }, { priority: "control", timeoutMs: 10_000 });
      return c.json(res);
    });

    // ---------- Phase 3 / v0.7.3 Parts B4 & C: Browser Engine Leases, Takeovers, Profiles, Tabs, SSO Probes & Doctor Sync ----------

    app.get("/api/v1/browser/takeovers", (c) => {
      const rawStatus = c.req.query("status");
      let statusFilter: "open" | "all" | BrowserTakeoverRecord["status"] = "open";
      if (rawStatus !== undefined && rawStatus.trim().length > 0) {
        const parsedStatus = TakeoverStatusFilterQuerySchema.safeParse(rawStatus.trim());
        if (!parsedStatus.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: `Invalid status query parameter: "${rawStatus}"`,
            },
            400,
          );
        }
        statusFilter = parsedStatus.data;
      }
      const rawLimit = c.req.query("limit");
      let limit: number | undefined;
      if (rawLimit !== undefined && rawLimit.trim().length > 0) {
        const n = Number(rawLimit);
        if (!Number.isInteger(n) || n < 1 || n > 1000) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: "limit query parameter must be an integer between 1 and 1000",
            },
            400,
          );
        }
        limit = n;
      }
      const sessionId = c.req.query("sessionId")?.trim() || undefined;
      const nodeId = c.req.query("nodeId")?.trim() || undefined;
      const profileId = c.req.query("profileId")?.trim() || undefined;

      const takeovers = this.orchestrator
        .listBrowserTakeovers({
          status: statusFilter,
          ...(sessionId ? { sessionId } : {}),
          ...(nodeId ? { nodeId } : {}),
          ...(profileId ? { profileId } : {}),
          ...(limit !== undefined ? { limit } : {}),
        })
        .map((rec) => this.enrichBrowserTakeover(rec));

      return c.json({ takeovers });
    });

    app.post("/api/v1/browser/takeovers", async (c) => {
      try {
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = CreateBrowserTakeoverRestBodySchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        const sess = this.orchestrator.getSession(body.sessionId);
        if (!sess) {
          return c.json(
            { error: "SESSION_NOT_FOUND", message: `Unknown session: ${body.sessionId}` },
            404,
          );
        }

        const trackedLease = body.leaseId
          ? this.browserLeases.get(body.leaseId)
          : this.browserLeases
              .listBySession(body.sessionId)
              .find(
                (l) =>
                  l.profileId === body.profileId &&
                  (!body.nodeId || l.nodeId === body.nodeId),
              );
        if (trackedLease && trackedLease.sessionId !== body.sessionId) {
          return c.json(
            {
              error: "BROWSER_LEASE_FORBIDDEN",
              message: `Browser lease "${trackedLease.leaseId}" does not belong to session "${body.sessionId}"`,
            },
            403,
          );
        }

        const targetNodeId = body.nodeId ?? trackedLease?.nodeId ?? sess.nodeId;
        const effectiveLeaseId = body.leaseId ?? trackedLease?.leaseId;
        const rawHint = body.hintUrl ?? trackedLease?.url;
        const redactedHintUrl = rawHint
          ? (sanitizeTakeoverUrl(rawHint) ?? redactSecrets(rawHint))
          : undefined;
        const safeCheckUrl = body.checkUrl
          ? (sanitizeTakeoverUrl(body.checkUrl) ?? body.checkUrl)
          : undefined;
        const reason = redactSecrets(body.reason?.trim() || "Human initiated browser takeover");

        const takeover = this.orchestrator.createBrowserTakeover({
          sessionId: body.sessionId,
          botId: sess.botId,
          nodeId: targetNodeId,
          profileId: body.profileId,
          ...(effectiveLeaseId ? { leaseId: effectiveLeaseId } : {}),
          ...(body.tabLabel ? { tabLabel: body.tabLabel } : {}),
          origin: body.origin,
          reason,
          ...(redactedHintUrl ? { hintUrl: redactedHintUrl } : {}),
          ...(safeCheckUrl ? { checkUrl: safeCheckUrl } : {}),
          ...(body.loginUrlPattern ? { loginUrlPattern: body.loginUrlPattern } : {}),
        });

        if (effectiveLeaseId) {
          this.pausedLeases.set(effectiveLeaseId, {
            takeoverId: takeover.id,
            sessionId: body.sessionId,
            nodeId: targetNodeId,
            profileId: body.profileId,
            pausedAt: Date.now(),
          });
          if (this.isNodeConnected(targetNodeId)) {
            await this.callNodeRpc(
              targetNodeId,
              "browser.pause_lease",
              { leaseId: effectiveLeaseId, takeoverId: takeover.id },
              { priority: "control", timeoutMs: 10_000 },
            ).catch(() => undefined);
          }
        }

        if (takeover.origin === "human_interrupt") {
          const existingLock = this.getActiveInteractiveProfileLock(targetNodeId, body.profileId);
          this.acquireInteractiveProfileLock({
            viewerId: existingLock?.viewerId ?? `takeover:${takeover.id}`,
            nodeId: targetNodeId,
            profileId: body.profileId,
            sessionId: body.sessionId,
            takeoverId: takeover.id,
            ...(effectiveLeaseId ? { leaseId: effectiveLeaseId } : {}),
            ...(body.tabLabel ? { tabLabel: body.tabLabel } : {}),
          });
        }

        if (safeCheckUrl !== undefined || body.loginUrlPattern !== undefined) {
          try {
            this.orchestrator.upsertBrowserProfileMeta(targetNodeId, body.profileId, {
              ...(safeCheckUrl !== undefined ? { checkUrl: safeCheckUrl } : {}),
              ...(body.loginUrlPattern !== undefined ? { loginUrlPattern: body.loginUrlPattern } : {}),
            });
          } catch {
            // Non-fatal metadata upsert
          }
        }

        this.broadcastBrowserTakeoversUpdated("created", takeover);
        return c.json({ takeover: this.enrichBrowserTakeover(takeover) }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status = err.code.endsWith("_NOT_FOUND") ? 404 : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });

    app.post("/api/v1/browser/takeovers/:id/claim", (c) => {
      const id = c.req.param("id");
      const takeover = this.orchestrator.markBrowserTakeoverInProgress(id);
      if (!takeover) {
        return c.json(
          { error: "TAKEOVER_NOT_FOUND", message: `Unknown browser takeover: ${id}` },
          404,
        );
      }
      this.broadcastBrowserTakeoversUpdated("claimed", takeover);
      return c.json({ takeover: this.enrichBrowserTakeover(takeover) });
    });

    app.post("/api/v1/browser/takeovers/:id/complete", async (c) => {
      try {
        const id = c.req.param("id");
        const rawText = await c.req.text();
        let rawBody: unknown = {};
        if (rawText.trim().length > 0) {
          try {
            rawBody = JSON.parse(rawText);
          } catch (parseErr) {
            return c.json(
              {
                error: "INVALID_REQUEST",
                message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
              },
              400,
            );
          }
        }
        const parsed = BrowserTakeoverCompleteInputSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        const outcome = await this.completeOrCancelBrowserTakeover({
          takeoverId: id,
          decision: "complete",
          resolvedBy: "owner:web",
          ...(body.note !== undefined ? { note: body.note } : {}),
          ...(body.runSsoProbe !== undefined ? { runSsoProbe: body.runSsoProbe } : {}),
          ...(body.checkUrl !== undefined ? { checkUrl: body.checkUrl } : {}),
          ...(body.loginUrlPattern !== undefined ? { loginUrlPattern: body.loginUrlPattern } : {}),
        });
        return c.json(outcome);
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "TAKEOVER_NOT_FOUND"
              ? 404
              : err.code === "TAKEOVER_ALREADY_RESOLVED"
                ? 409
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });

    app.post("/api/v1/browser/takeovers/:id/cancel", async (c) => {
      try {
        const id = c.req.param("id");
        const rawText = await c.req.text();
        let rawBody: unknown = {};
        if (rawText.trim().length > 0) {
          try {
            rawBody = JSON.parse(rawText);
          } catch (parseErr) {
            return c.json(
              {
                error: "INVALID_REQUEST",
                message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
              },
              400,
            );
          }
        }
        const parsed = BrowserTakeoverCancelInputSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const outcome = await this.completeOrCancelBrowserTakeover({
          takeoverId: id,
          decision: "cancel",
          resolvedBy: "owner:web",
          ...(parsed.data.reason !== undefined ? { note: parsed.data.reason } : {}),
        });
        return c.json(outcome);
      } catch (err) {
        if (err instanceof GuardrailError) {
          const status =
            err.code === "TAKEOVER_NOT_FOUND"
              ? 404
              : err.code === "TAKEOVER_ALREADY_RESOLVED"
                ? 409
                : 400;
          return c.json({ error: err.code, message: err.message }, status);
        }
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/browser/profiles", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const includeSizeRaw = c.req.query("includeSize");
        let includeSize = false;
        if (includeSizeRaw !== undefined) {
          const norm = includeSizeRaw.trim().toLowerCase();
          if (norm === "true" || norm === "1") {
            includeSize = true;
          } else if (norm === "false" || norm === "0") {
            includeSize = false;
          } else {
            return c.json(
              { error: "INVALID_REQUEST", message: "includeSize query param must be true or false" },
              400,
            );
          }
        }
        const params = BrowserListProfilesParamsSchema.parse({ includeSize });
        const res = await this.callNodeRpc<BrowserListProfilesResult>(
          nodeId,
          "browser.list_profiles",
          params,
          { timeoutMs: 30_000 },
        );
        const metas = this.orchestrator.listBrowserProfilesMeta(nodeId);
        const mergedProfiles = mergeBrowserProfilesWithMeta({
          profiles: Array.isArray(res?.profiles) ? res.profiles : [],
          metas,
          pausedLeases: this.pausedLeases,
          isStreamActive: (profileId) => this.hasActiveBrowserStream(nodeId, profileId),
        });
        return c.json({ profiles: mergedProfiles });
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.put("/api/v1/nodes/:nodeId/browser/profiles/:profileId/meta", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const profileId = c.req.param("profileId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserProfileMetaUpsertSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        if (typeof parsed.data.checkUrl === "string") {
          assertHttpOrHttpsUrl(parsed.data.checkUrl, "checkUrl");
        }
        const meta = this.orchestrator.upsertBrowserProfileMeta(nodeId, profileId, parsed.data);
        return c.json({ meta });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/browser/profiles/:profileId/tabs", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const profileId = c.req.param("profileId");
        const parsed = BrowserListTabsParamsSchema.safeParse({ profileId });
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "profileId"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const res = await this.callNodeRpc<BrowserListTabsResult>(
          nodeId,
          "browser.list_tabs",
          parsed.data,
          { timeoutMs: 30_000 },
        );
        const enrichedTabs = Array.isArray(res?.tabs)
          ? res.tabs.map((tab) => ({
              ...tab,
              paused: Boolean(tab.paused || (tab.leaseId && this.pausedLeases.has(tab.leaseId))),
            }))
          : [];
        return c.json({ ...res, tabs: enrichedTabs });
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/tabs/focus", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserFocusTabParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const res = await this.callNodeRpc(nodeId, "browser.focus_tab", parsed.data, {
          priority: "control",
          timeoutMs: 20_000,
        });
        return c.json(res);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/tabs/close", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserCloseTabParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const res = await this.callNodeRpc<{
          profileId?: string;
          target?: string;
          closed?: boolean;
          releasedLeaseId?: string;
        }>(nodeId, "browser.close_tab", parsed.data, {
          priority: "control",
          timeoutMs: 20_000,
        });
        if (typeof res?.releasedLeaseId === "string" && res.releasedLeaseId.trim().length > 0) {
          this.browserLeases.delete(res.releasedLeaseId);
          this.pausedLeases.delete(res.releasedLeaseId);
        }
        return c.json(res);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/navigate", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserNavigateParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        if (body.action === "open" && body.url) {
          assertHttpOrHttpsUrl(body.url, "url");
        }
        const res = await this.callNodeRpc(nodeId, "browser.navigate", body, {
          priority: "control",
          timeoutMs: 30_000,
        });
        if (body.leaseId) {
          this.browserLeases.touch(
            body.leaseId,
            body.action === "open" && body.url ? { url: body.url } : undefined,
          );
        }
        return c.json(res);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/lease", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserLeaseRequestSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        const res = await this.callNodeRpc<Record<string, unknown>>(nodeId, "browser.acquire", body, {
          timeoutMs: 45_000,
        });
        const lease = unwrapAcquiredBrowserLease(res);
        if (lease) {
          this.browserLeases.register({
            leaseId: lease.leaseId,
            nodeId,
            profileId: lease.profileId ?? body.profileId,
            sessionId: lease.sessionId ?? body.sessionId,
            allowedDomains: normalizeBrowserAllowedDomains(body.allowedDomains),
            ephemeral: body.ephemeral === true,
            lastUsedAt: lease.lastUsedAt ?? lease.createdAt ?? Date.now(),
            source: "api",
            tabIndex: lease.tabIndex,
            targetId: lease.targetId,
            url: lease.url ?? body.initialUrl,
          });
        }
        return c.json(res, 201);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/action", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserActionParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const body = parsed.data;
        const rawRes = await this.callNodeRpc<Record<string, unknown>>(nodeId, "browser.action", body, {
          timeoutMs: 45_000,
        });
        const navigatedUrl =
          body.action === "open"
            ? (typeof body.target === "string" ? body.target : typeof body.value === "string" ? body.value : undefined)
            : undefined;
        const tracked = this.browserLeases.touch(
          body.leaseId,
          navigatedUrl !== undefined ? { url: navigatedUrl } : undefined,
        );
        const reqBaseUrl = this.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materialized = this.materializeBrowserActionResult(rawRes, {
          sessionId: tracked?.sessionId,
          baseUrl: reqBaseUrl,
        });
        return c.json(materialized);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.delete("/api/v1/nodes/:nodeId/browser/lease/:leaseId", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const leaseId = c.req.param("leaseId");
        this.browserLeases.delete(leaseId);
        this.pausedLeases.delete(leaseId);
        const res = await this.callNodeRpc(nodeId, "browser.release", { leaseId }, { timeoutMs: 15_000 });
        return c.json(res);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/browser/sso-probe", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = BrowserSsoProbeParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const res = await this.callNodeRpc(nodeId, "browser.sso_probe", parsed.data, { timeoutMs: 45_000 });
        this.persistSsoProbeMeta(nodeId, parsed.data.profileId, res, {
          checkUrl: parsed.data.checkUrl,
          loginUrlPattern: parsed.data.loginUrlPattern,
        });
        return c.json(res);
      } catch (err) {
        const mapped = classifyBrowserRpcError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    // Owner-only control plane REST API (NEVER registered in ControlledToolGateway / MCP!)
    app.post("/api/v1/nodes/:nodeId/doctor/sync", async (c) => {
      const nodeId = c.req.param("nodeId");
      const rawText = await c.req.text();
      let rawBody: unknown = {};
      if (rawText.trim().length > 0) {
        try {
          rawBody = JSON.parse(rawText);
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
      }
      const parsed = NodeDoctorSyncParamsSchema.safeParse(rawBody);
      if (!parsed.success) {
        return c.json(
          {
            error: "INVALID_REQUEST",
            message: parsed.error.issues
              .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
              .join("; "),
          },
          400,
        );
      }
      if (!this.isNodeConnected(nodeId)) {
        return c.json(
          { error: "NODE_OFFLINE", message: `Node "${nodeId}" is offline` },
          503,
        );
      }
      if (this.doctorSyncInFlight.has(nodeId)) {
        return c.json(
          {
            error: "DOCTOR_SYNC_IN_PROGRESS",
            message: `Doctor sync is already in progress on node "${nodeId}"`,
          },
          409,
        );
      }

      this.doctorSyncInFlight.add(nodeId);
      try {
        const raw = await this.callNodeRpc<unknown>(nodeId, "node.doctor_sync", parsed.data, {
          priority: "control",
          timeoutMs: 150_000,
        });
        const extracted = extractDoctorSyncResponse(raw);
        let latestCaps = extracted.capabilities;
        if (extracted.capabilities) {
          const updated = this.applyNodeCapabilitiesUpdate(nodeId, extracted.capabilities);
          if (updated) {
            latestCaps = updated.capabilities;
          }
        }
        return c.json({
          ok: true,
          report: extracted.report,
          ...(latestCaps ? { capabilities: latestCaps } : {}),
        });
      } catch (err) {
        if (err instanceof NodeNotConnectedError) {
          return c.json({ error: "NODE_OFFLINE", message: redactSecrets(err.message) }, 503);
        }
        if (err instanceof Error && /\bDOCTOR_SYNC_IN_PROGRESS\b/.test(err.message)) {
          return c.json({ error: "DOCTOR_SYNC_IN_PROGRESS", message: redactSecrets(err.message) }, 409);
        }
        if ((err instanceof Error && err.name === "ZodError") || err instanceof SyntaxError) {
          return c.json({ error: "INVALID_REQUEST", message: redactSecrets(err.message) }, 400);
        }
        if (err instanceof Error && BROWSER_TIMEOUT_RE.test(err.message)) {
          return c.json({ error: "DOCTOR_SYNC_TIMEOUT", message: redactSecrets(err.message) }, 504);
        }
        if (err instanceof NodeRpcError) {
          return c.json({ error: "DOCTOR_SYNC_FAILED", message: redactSecrets(err.message) }, 502);
        }
        throw err;
      } finally {
        this.doctorSyncInFlight.delete(nodeId);
      }
    });

    // ---------- Part D (v0.7.4): Native Desktop CUA REST APIs ----------

    const mapDesktopCuaRestError = (err: unknown, rawSensitiveText?: string) =>
      classifyDesktopCuaError(err, {
        isNodeNotConnected: (e) => e instanceof NodeNotConnectedError,
        asGuardrailError: (e) => (e instanceof GuardrailError ? { code: e.code, message: e.message } : null),
        rawSensitiveText,
      });

    app.get("/api/v1/nodes/:nodeId/computer/capabilities", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const refreshParsed = parseOptionalBooleanQuery(c.req.query("refresh"), "refresh");
        if (!refreshParsed.ok) {
          return c.json({ error: "INVALID_REQUEST", message: refreshParsed.message }, 400);
        }
        const params = DesktopCuaCapabilitiesParamsSchema.parse({
          ...(refreshParsed.value !== undefined ? { refresh: refreshParsed.value } : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaCapabilities>(
          nodeId,
          "computer.capabilities",
          params,
          { timeoutMs: 15_000 },
        );
        return c.json(DesktopCuaCapabilitiesSchema.parse(raw));
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/computer/apps", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const includeBgParsed = parseOptionalBooleanQuery(
          c.req.query("includeBackground"),
          "includeBackground",
        );
        if (!includeBgParsed.ok) {
          return c.json({ error: "INVALID_REQUEST", message: includeBgParsed.message }, 400);
        }
        const params = DesktopCuaAppsParamsSchema.parse({
          ...(includeBgParsed.value !== undefined
            ? { includeBackground: includeBgParsed.value }
            : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaAppsResult>(
          nodeId,
          "computer.apps",
          params,
          { timeoutMs: 20_000 },
        );
        return c.json(DesktopCuaAppsResultSchema.parse(raw));
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.get("/api/v1/nodes/:nodeId/computer/windows", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const includeMinParsed = parseOptionalBooleanQuery(
          c.req.query("includeMinimized"),
          "includeMinimized",
        );
        if (!includeMinParsed.ok) {
          return c.json({ error: "INVALID_REQUEST", message: includeMinParsed.message }, 400);
        }
        const appIdRaw = c.req.query("appId")?.trim();
        const params = DesktopCuaWindowsParamsSchema.parse({
          ...(appIdRaw ? { appId: appIdRaw } : {}),
          ...(includeMinParsed.value !== undefined
            ? { includeMinimized: includeMinParsed.value }
            : {}),
        });
        const raw = await this.callDesktopCuaRpc<DesktopCuaWindowsResult>(
          nodeId,
          "computer.windows",
          params,
          { timeoutMs: 20_000 },
        );
        const parsed = DesktopCuaWindowsResultSchema.parse(raw);
        return c.json({
          windows: parsed.windows.map((w) => ({
            ...w,
            title: redactSecrets(w.title),
          })),
        });
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/computer/snapshot", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = DesktopCuaSnapshotParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const raw = await this.callDesktopCuaRpc<DesktopCuaSnapshotResult>(
          nodeId,
          "computer.snapshot",
          parsed.data,
          { timeoutMs: 30_000 },
        );
        return c.json(DesktopCuaSnapshotResultSchema.parse(raw));
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/computer/screenshot", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = DesktopCuaScreenshotParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        const raw = await this.callDesktopCuaRpc<unknown>(
          nodeId,
          "computer.screenshot",
          parsed.data,
          { timeoutMs: 30_000 },
        );
        const reqBaseUrl = this.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const materialized = this.materializeDesktopCuaScreenshot(raw, {
          nodeId,
          baseUrl: reqBaseUrl,
        });
        return c.json(materialized);
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err);
        if (mapped) return c.json(mapped.body, mapped.status);
        throw err;
      }
    });

    app.post("/api/v1/nodes/:nodeId/computer/action", async (c) => {
      let sensitiveText: string | undefined;
      try {
        const nodeId = c.req.param("nodeId");
        let rawBody: unknown;
        try {
          rawBody = await c.req.json();
        } catch (parseErr) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parseErr instanceof Error ? parseErr.message : "Invalid JSON request body",
            },
            400,
          );
        }
        const parsed = DesktopCuaActionParamsSchema.safeParse(rawBody);
        if (!parsed.success) {
          return c.json(
            {
              error: "INVALID_REQUEST",
              message: parsed.error.issues
                .map((issue) => `${issue.path.join(".") || "body"}: ${issue.message}`)
                .join("; "),
            },
            400,
          );
        }
        if (
          (parsed.data.action === "type_text" || parsed.data.action === "set_value") &&
          typeof parsed.data.text === "string"
        ) {
          sensitiveText = parsed.data.text;
        }
        const raw = await this.callDesktopCuaRpc<DesktopCuaActionResult>(
          nodeId,
          "computer.action",
          parsed.data,
          { timeoutMs: 30_000 },
        );
        return c.json(DesktopCuaActionResultSchema.parse(raw));
      } catch (err) {
        const mapped = mapDesktopCuaRestError(err, sensitiveText);
        if (mapped) return c.json(mapped.body, mapped.status);
        if (sensitiveText && err instanceof Error) {
          throw new Error(scrubRawTextFromErrorMessage(err.message, sensitiveText));
        }
        throw err;
      }
    });

    // Optional built Web PWA static serving (for `nous all-in-one` / production Hub)
    if (this.webDistDir && existsSync(this.webDistDir)) {
      const distRoot = this.webDistDir;
      app.get("*", (c) => {
        const reqPath = c.req.path === "/" ? "/index.html" : c.req.path;
        const safeRel = normalize(reqPath).replace(/^(\.\.(\/|\\|$))+/, "");
        let candidate = resolve(distRoot, `.${safeRel.startsWith("/") ? safeRel : `/${safeRel}`}`);
        if (
          (candidate !== distRoot && !candidate.startsWith(`${distRoot}${sep}`)) ||
          !existsSync(candidate) ||
          !statSync(candidate).isFile()
        ) {
          candidate = join(distRoot, "index.html");
        }
        if (!existsSync(candidate)) {
          return c.text("Not Found", 404);
        }
        const mime = STATIC_MIME[extname(candidate).toLowerCase()] ?? "application/octet-stream";
        return new Response(new Uint8Array(readFileSync(candidate)), {
          status: 200,
          headers: { "content-type": mime },
        });
      });
    }

    return app;
  }
}
