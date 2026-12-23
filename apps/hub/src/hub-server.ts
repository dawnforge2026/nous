import { serve, type ServerType } from "@hono/node-server";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import type { IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, normalize, resolve, sep } from "node:path";
import { Hono } from "hono";
import { WebSocketServer, type WebSocket } from "ws";
import {
  buildApprovalCard,
  buildSkillDraftCard,
  ChannelGateway,
  resolveChannelRoute,
  type ArtifactBridge,
  type ChannelAdapter,
  type NonOwnerPolicyMode,
} from "@nous/channel-sdk";
import { WebhookChannelAdapter } from "@nous/channel-webhook";
import {
  ArtifactStore,
  CoreDatabase,
  CoreEventBus,
  CoreOrchestrator,
  GuardrailError,
  HubCronScheduler,
  IdempotencyConflictError,
  isSilentNoReply,
  OutboxWorker,
  type BotRecord,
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
  type BotKnowledgeTarget,
} from "@nous/knowledge";
import {
  AcpPermissionPolicySchema,
  ApprovalRequestSchema,
  ApprovalResolutionSchema,
  ArtifactRefSchema,
  BrowserActionParamsSchema,
  BrowserInputEventSchema,
  BrowserLeaseRequestSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamFrameSchema,
  HostExecParamsSchema,
  KnowledgeFileWriteInputSchema,
  McpServerConfigSchema,
  NodeHeartbeatParamsSchema,
  NodeRegisterParamsSchema,
  OutboundResponseSchema,
  ProjectCreateInputSchema,
  ProjectSessionCreateInputSchema,
  ProjectUpdateInputSchema,
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RpcFrameSchema,
  SessionEventPushSchema,
  SessionUpdateInputSchema,
  WorktreeCreateParamsSchema,
  WorktreeListParamsSchema,
  WorktreeLiveDiffModeSchema,
  WorktreeRemoveParamsSchema,
  type AcpPermissionPolicy,
  type ApprovalRequest,
  type ArtifactRef,
  type ChannelRouteRule,
  type CronJob,
  type McpServerConfig,
  type OutboundResponse,
  type ProviderCatalogEntry,
  type SkillDraft,
  type WirePriority,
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
import { ControlledToolGateway } from "./controlled-tools.js";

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

function normalizeRemotePath(platform: string, p: string): string {
  const trimmed = p.trim();
  if (platform === "win32") {
    return trimmed.replaceAll("/", "\\").replace(/\\+$/, "");
  }
  const clean = trimmed.replace(/\/+$/, "");
  return clean || "/";
}

function dirnameRemotePath(platform: string, p: string): string {
  const norm = normalizeRemotePath(platform, p);
  const sepChar = platform === "win32" ? "\\" : "/";
  const idx = norm.lastIndexOf(sepChar);
  if (idx <= 0) return platform === "win32" ? norm : "/";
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

function isUnderRemoteRoot(platform: string, candidate: string, roots: string[]): boolean {
  if (roots.length === 0) return true;
  const sepChar = platform === "win32" ? "\\" : "/";
  const normCand = normalizeRemotePath(platform, candidate);
  const cmpCand = platform === "win32" ? normCand.toLowerCase() : normCand;
  return roots.some((root) => {
    const normRoot = normalizeRemotePath(platform, root);
    const cmpRoot = platform === "win32" ? normRoot.toLowerCase() : normRoot;
    return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}${sepChar}`);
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
 * Tagged `outboxRetryable = true` so `OutboxWorker` can briefly retry `node.run_turn`
 * across transient 1–3s reconnect windows without ever replaying ambiguous post-dispatch failures.
 */
export class NodeNotConnectedError extends Error implements OutboxRetryableError {
  public readonly outboxRetryable = true;
  public readonly outboxMaxAttempts = 3;

  constructor(public readonly nodeId: string) {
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
  /** Optional override URL for `GET /api/v1/updates/latest` (defaults to GitHub Releases `latest.json`). */
  updateManifestUrl?: string;
}

interface ConnectedNode {
  nodeId: string;
  ws: WebSocket;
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

const DEFAULT_UPDATE_MANIFEST_URL =
  "https://github.com/dawnforge2026/nous/releases/latest/download/latest.json";
const DEFAULT_RELEASE_PAGE_URL = "https://github.com/dawnforge2026/nous/releases/latest";
const UPDATE_CACHE_TTL_MS = 10 * 60_000;

/**
 * Single-authority Hub server:
 * - Hono HTTP control API + HMAC-signed Artifact Store + session-scoped MCP-over-ACP HTTP gateway
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth + non-loopback pairing guard
 * - Real-time UI event WS (`/ws/ui`), end-to-end real-`ack` Browser Stream proxy (`/ws/browser/:nodeId/:profileId`),
 *   and bidirectional interactive PTY WS proxy (`/ws/pty/:nodeId/:name`)
 * - Priority send queues (`control` > `normal` > `stream`) + 4-lane OutboxWorker with restart recovery
 * - Platform-agnostic ChannelGateway + Three-Layer KnowledgeRegistry + Multi-Bot Collaboration + HubCronScheduler
 */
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
  public readonly app: Hono;
  public readonly apiToken: string;

  private server: ServerType | null = null;
  private wss: WebSocketServer | null = null;
  private staleTurnTimer: NodeJS.Timeout | null = null;
  private nodeHealthTimer: NodeJS.Timeout | null = null;
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly uiClients = new Set<WebSocket>();
  /** Key: `${nodeId}::${profileId}` -> set of Web PWA browser takeover sockets */
  private readonly browserClients = new Map<string, Set<WebSocket>>();
  /** Key: `${nodeId}::${name}` -> set of interactive PTY WebSocket clients */
  private readonly ptyClients = new Map<string, Set<WebSocket>>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly sessionLastCwd = new Map<string, string>();
  private readonly nodeEnrollTokens = new Map<string, NodeEnrollTokenRecord>();
  private readonly updateManifestUrl: string;
  private cachedLatestUpdate: CachedLatestUpdate | null = null;
  private inFlightUpdateFetch: Promise<CachedLatestUpdate> | null = null;
  private readonly trustedKeys: Map<string, string>;
  private readonly allowAutoEnroll: boolean;
  private readonly requireNodeEnrollToken: boolean;
  private readonly staleInflightTurnTtlMs: number;
  private readonly nodePingIntervalMs: number;
  private readonly nodeMaxMissedPongs: number;
  private readonly nodeHeartbeatTimeoutMs: number;
  private readonly staticMcpServers: McpServerConfig[];
  private readonly host: string;
  private readonly configuredPublicBaseUrl?: string;
  private readonly requestedPort: number;
  private readonly defaultBotId?: string;
  private channelRoutes: ChannelRouteRule[];
  private readonly channelDefaultBots: Map<string, string>;
  private readonly defaultCwd?: string;
  private readonly defaultUseSandbox: boolean;
  private readonly webDistDir?: string;
  private readonly cookieSecret: string;
  private readonly extraAllowedOrigins: Set<string>;
  private readonly unsubscribeBus: () => void;
  private readonly unsubscribeUiEphemeral: () => void;
  private readonly unsubscribeUiDurable: () => void;
  private boundPort = 0;

  constructor(opts: HubServerOptions) {
    this.host = opts.host ?? "127.0.0.1";
    this.updateManifestUrl =
      opts.updateManifestUrl?.trim() ||
      process.env.NOUS_UPDATER_ENDPOINT?.trim() ||
      DEFAULT_UPDATE_MANIFEST_URL;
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
    this.webDistDir = opts.webDistDir ? resolve(opts.webDistDir) : undefined;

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
    this.orchestrator = new CoreOrchestrator(this.coreDb, this.eventBus);
    this.outbox = new OutboxWorker(this.orchestrator, {
      pollIntervalMs: opts.outboxPollMs ?? 30,
      baseRetryDelayMs: opts.outboxBaseRetryDelayMs ?? 500,
    });
    this.artifacts = new ArtifactStore(
      this.coreDb,
      opts.artifactDir ??
        (opts.dbPath === ":memory:"
          ? join(tmpdir(), `nous-artifacts-${randomUUID().slice(0, 8)}`)
          : `${opts.dbPath}.artifacts`),
      hmacSecret,
    );
    this.knowledge = new KnowledgeRegistry(
      opts.knowledgeDir ??
        (opts.dbPath === ":memory:"
          ? join(tmpdir(), `nous-knowledge-${randomUUID().slice(0, 8)}`)
          : `${opts.dbPath}.knowledge`),
      { externalSkillDirs: opts.externalSkillDirs },
    );
    this.tools = new ControlledToolGateway(
      this.orchestrator,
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
              if (envelope.channelMeta && Object.keys(envelope.channelMeta).length > 0) {
                const prevChannelMeta = this.extractBindingChannelMeta(existing.meta) ?? {};
                this.orchestrator.upsertChannelBinding(channelId, bindingKey, sess.id, {
                  ...existing.meta,
                  conversationKey,
                  threadKey,
                  channelMeta: { ...prevChannelMeta, ...envelope.channelMeta },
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
          this.orchestrator.submitTurn({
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
        cancelSession: async (sessionId, reason) => {
          this.orchestrator.cancelSessionTree(sessionId, reason);
        },
      },
      { nonOwnerMode: opts.nonOwnerMode ?? "ignore" },
    );

    this.cron = new HubCronScheduler(
      {
        listJobs: () => this.orchestrator.listCronJobs(),
        markJobRan: (id, now) => this.orchestrator.markCronJobRan(id, now),
        onTrigger: async (job, now) => {
          await this.executeCronJob(job, now);
        },
      },
      opts.cronTickMs ?? 30_000,
    );

    this.registerBuiltinControlledTools();
    this.registerOutboxHandlers();
    this.unsubscribeBus = this.wireDurableEventListeners();
    this.unsubscribeUiEphemeral = this.eventBus.onDelta((evt) => {
      this.broadcastUi({ scope: "ephemeral", event: evt });
    });
    this.unsubscribeUiDurable = this.eventBus.onDurable((evt) => {
      this.broadcastUi({ scope: "durable", event: evt });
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
    this.orchestrator.recoverOrphanedInflightEffects();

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
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          this.handleNodeSocket(ws, upgradeAuth);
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
        const maxFps = Number(fullUrl.searchParams.get("maxFps") ?? 15);
        this.wss!.handleUpgrade(req, socket, head, (ws) => {
          void this.handleBrowserProxySocket(ws, nodeId, profileId, Number.isFinite(maxFps) ? maxFps : 15);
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
    this.cron.stop();
    this.outbox.stop();
    this.unsubscribeBus();
    this.unsubscribeUiEphemeral();
    this.unsubscribeUiDurable();
    this.tools.dispose();
    await this.channels.stopAll();

    for (const ws of this.uiClients) {
      ws.close();
    }
    this.uiClients.clear();

    for (const set of this.browserClients.values()) {
      for (const ws of set) ws.close();
    }
    this.browserClients.clear();

    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Hub shutting down"));
    }
    this.pendingRpcs.clear();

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

  public async reviewAndApplySkillDraft(params: {
    draftId: string;
    approve: boolean;
    removeInvariantIds?: string[];
  }): Promise<{
    status: string;
    draft?: SkillDraft;
    commitOid?: string;
    relativePath?: string;
    createdBot?: BotRecord;
    error?: string;
  }> {
    const draft = this.orchestrator.getSkillDraft(params.draftId);
    if (!draft) {
      return { status: "not_found", error: `Unknown skill draft: ${params.draftId}` };
    }
    if (!params.approve) {
      const updated = this.orchestrator.updateSkillDraftStatus(draft.id, "rejected") ?? draft;
      return { status: "rejected", draft: updated };
    }

    try {
      const applied = await this.knowledge.applyApprovedDraft(draft, {
        removeInvariantIds: params.removeInvariantIds,
      });

      let createdBot: BotRecord | undefined;
      if (draft.kind === "bot_blueprint" && applied.botBlueprint) {
        const bp = applied.botBlueprint;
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
        draft: updated,
        commitOid: applied.commitOid,
        relativePath: applied.relativePath,
        ...(createdBot ? { createdBot } : {}),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { status: "validation_failed", draft, error: msg };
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
    this.rejectPendingRpcsForNode(nodeId, reason);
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
    // L0: Read-only bilingual FTS5 + per-Bot filtered L3 skill index search
    this.tools.registerTool(
      {
        name: "nous_knowledge_search",
        description: "Search historical session_fts (Chinese/English/code) and the caller Bot's enabled L3 skill index.",
        level: "L0",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            botId: { type: "string" },
            limit: { type: "number" },
          },
          required: ["query"],
        },
      },
      async (args, ctx) => {
        const query = String(args.query ?? "");
        const limit = typeof args.limit === "number" ? args.limit : 10;
        const explicitBot =
          typeof args.botId === "string"
            ? this.botKnowledgeTarget(this.orchestrator.getBotByNameOrId(args.botId))
            : this.resolveSessionBotTarget(ctx.sessionId);
        const hits = this.orchestrator.searchHistory(query, limit);
        const skills = this.knowledge
          .listSkillIndex(explicitBot)
          .filter(
            (s) =>
              s.name.toLowerCase().includes(query.toLowerCase()) ||
              s.description.toLowerCase().includes(query.toLowerCase()),
          );
        return { hits, skills };
      },
    );

    // L0: Progressive on-demand L3 skill & reference loader (supports `references/*.md`)
    this.tools.registerTool(
      {
        name: "nous_knowledge_load_skill",
        description:
          "Load full SKILL.md body (+ scripts[] and references[]) or a specific on-demand reference file (`reference`) for a skill.",
        level: "L0",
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
        const name = String(args.name ?? "");
        const refPath = typeof args.reference === "string" ? args.reference.trim() : "";
        const target = this.resolveSessionBotTarget(ctx.sessionId);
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

    // L1: Cross-Bot non-blocking task delegation with parent-child linkage & guardrails
    this.tools.registerTool(
      {
        name: "nous_bot_delegate",
        description:
          "Delegate a task non-blocking to another Bot (on any connected Node) by creating or reusing a child session linked to the caller session. Automatically wakes the parent when the child finishes.",
        level: "L1",
        inputSchema: {
          type: "object",
          properties: {
            targetBot: { type: "string", description: "Target Bot ID, name, or slug" },
            prompt: { type: "string", description: "Task prompt for the delegated Bot" },
            cwd: { type: "string", description: "Optional working directory (defaults to target Bot homeDir)" },
            nodeId: { type: "string", description: "Optional override Node ID" },
            entityKey: { type: "string", description: "Optional entity key for cycle detection" },
            targetSessionId: { type: "string", description: "Optional existing child session ID to reuse" },
            worktreeId: { type: "string" },
            useSandbox: { type: "boolean" },
          },
          required: ["targetBot", "prompt"],
        },
      },
      async (args, ctx) => {
        const targetBotRef = String(args.targetBot ?? "").trim();
        const prompt = String(args.prompt ?? "").trim();
        if (!targetBotRef || !prompt) {
          throw new Error("targetBot and prompt are required");
        }
        const targetBot = this.orchestrator.getBotByNameOrId(targetBotRef);
        if (!targetBot) {
          throw new Error(`Unknown targetBot: ${targetBotRef}`);
        }

        let childSess =
          typeof args.targetSessionId === "string" && args.targetSessionId.trim()
            ? this.orchestrator.getSession(args.targetSessionId.trim())
            : null;
        if (childSess && childSess.botId !== targetBot.id) {
          throw new Error(`targetSessionId ${childSess.id} does not belong to bot ${targetBot.name}`);
        }
        if (!childSess) {
          childSess = this.orchestrator.createSession({
            botId: targetBot.id,
            nodeId: typeof args.nodeId === "string" ? args.nodeId : targetBot.defaultNodeId,
            parentSessionId: ctx.sessionId,
            entityKey: typeof args.entityKey === "string" ? args.entityKey : undefined,
            worktreeId: typeof args.worktreeId === "string" ? args.worktreeId : undefined,
          });
        }

        // Never check remote bot.homeDir with local Hub existsSync (cross-OS path space belongs to target Node)
        const cwd =
          typeof args.cwd === "string" && args.cwd.trim()
            ? args.cwd.trim()
            : targetBot.homeDir.trim() ||
              this.sessionLastCwd.get(ctx.sessionId) ||
              this.defaultCwd ||
              process.cwd();
        const useSandbox =
          typeof args.useSandbox === "boolean" ? args.useSandbox : this.defaultUseSandbox;

        const receipt = this.orchestrator.submitTurn({
          callerId: `delegate:${ctx.sessionId}`,
          requestId: `del_${randomUUID().slice(0, 12)}`,
          sessionId: childSess.id,
          userPrompt: prompt,
          cwd,
          useSandbox,
        });

        return {
          childSessionId: receipt.sessionId,
          runId: receipt.runId,
          jobId: receipt.jobId,
          targetBotId: targetBot.id,
          targetBotName: targetBot.name,
          targetNodeId: childSess.nodeId,
          delegationDepth: childSess.delegationDepth,
        };
      },
    );

    // L1: Send follow-up prompt (or live steer if running) to an existing child/peer session
    this.tools.registerTool(
      {
        name: "nous_session_send",
        description:
          "Send a follow-up message to an existing session (steers live if running, otherwise submits a follow-up turn).",
        level: "L1",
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
        const sess = this.orchestrator.getSession(targetSessionId);
        if (!sess) throw new Error(`Unknown session: ${targetSessionId}`);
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
            : bot?.homeDir ?? this.defaultCwd ?? process.cwd();
        const useSandbox =
          typeof args.useSandbox === "boolean" ? args.useSandbox : this.defaultUseSandbox;

        const receipt = this.orchestrator.submitTurn({
          callerId: `session_send:${ctx.sessionId}`,
          requestId: `send_${randomUUID().slice(0, 12)}`,
          sessionId: targetSessionId,
          userPrompt: text,
          cwd,
          useSandbox,
        });
        return {
          sessionId: receipt.sessionId,
          mode: "submitted_turn",
          runId: receipt.runId,
          jobId: receipt.jobId,
        };
      },
    );

    // L0: Read-only status/progress/result query for a session or all children of the caller session
    this.tools.registerTool(
      {
        name: "nous_session_status",
        description:
          "Read-only status, token usage, and latest summary for a specific sessionId or all child sessions of the current session.",
        level: "L0",
        inputSchema: {
          type: "object",
          properties: {
            sessionId: { type: "string" },
          },
        },
      },
      async (args, ctx) => {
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
            status: s.status,
            turnCount: s.turnCount,
            stepCount: s.stepCount,
            totalInputTokens: s.totalInputTokens,
            totalOutputTokens: s.totalOutputTokens,
            lastSummary,
          };
        };

        if (typeof args.sessionId === "string" && args.sessionId.trim()) {
          const summary = summarizeSession(args.sessionId.trim());
          return summary ? { found: true, session: summary } : { found: false };
        }
        const children = this.orchestrator.listChildSessions(ctx.sessionId);
        return {
          parentSessionId: ctx.sessionId,
          children: children.map((c) => summarizeSession(c.id)).filter(Boolean),
        };
      },
    );

    // L0: List configured Bots and their default Node online status (for multi-bot discovery)
    this.tools.registerTool(
      {
        name: "nous_bot_list",
        description:
          "Read-only list of all configured Bots (id, name, slug, defaultNodeId, nodeStatus, defaultProvider, defaultModel, defaultEffort, permissionPolicy, acpPermissionPolicy, homeDir, enabledSkills, skillPacks).",
        level: "L0",
        inputSchema: {
          type: "object",
          properties: {},
        },
      },
      async () => {
        const nodesById = new Map(this.orchestrator.listNodes().map((n) => [n.id, n]));
        const bots = this.orchestrator.listBots().map((b) => ({
          id: b.id,
          name: b.name,
          slug: b.slug,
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
        }));
        return { bots };
      },
    );

    // L0: List Git worktrees for a repository on the target (or session's) Node
    this.tools.registerTool(
      {
        name: "nous_worktree_list",
        description: "List managed Git worktrees for a repository on a Node (defaults to the caller session's Node).",
        level: "L0",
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

    // L1: Create a managed Git worktree on the target (or session's) Node
    this.tools.registerTool(
      {
        name: "nous_worktree_create",
        description:
          "Create an isolated Git worktree (with optional CoW/sparse paths) on a Node (defaults to the caller session's Node).",
        level: "L1",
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
        return this.callNodeRpc(targetNodeId, "worktree.create", params, {
          priority: "normal",
          timeoutMs: 30_000,
        });
      },
    );

    // L1: Remove a managed Git worktree on the target (or session's) Node
    this.tools.registerTool(
      {
        name: "nous_worktree_remove",
        description: "Remove a managed Git worktree on a Node (defaults to the caller session's Node).",
        level: "L1",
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
          force: Boolean(args.force),
        });
        return this.callNodeRpc(targetNodeId, "worktree.remove", params, {
          priority: "normal",
          timeoutMs: 30_000,
        });
      },
    );

    // L1: Propose a new skill/invariant draft (never writes to Knowledge repo without owner approval!)
    this.tools.registerTool(
      {
        name: "nous_knowledge_propose_draft",
        description: "Propose a skill_draft, invariant, or bot_blueprint draft for owner review and Git commit.",
        level: "L1",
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
  }

  // ---------- Parent-Child Async Wakeup & Coalescing ----------

  private resolveActiveParentSession(childSessionId: string): SessionRecord | null {
    const child = this.orchestrator.getSession(childSessionId);
    if (!child || !child.parentSessionId) return null;
    let cursor: SessionRecord | null = this.orchestrator.getSession(child.parentSessionId);
    // 1. Walk up past closed rollover predecessors of the child itself (rollover preserves delegationDepth)
    while (
      cursor &&
      cursor.status === "closed" &&
      cursor.botId === child.botId &&
      cursor.delegationDepth === child.delegationDepth
    ) {
      cursor = cursor.parentSessionId ? this.orchestrator.getSession(cursor.parentSessionId) : null;
    }
    if (!cursor) return null;
    // 2. If the delegating parent itself rolled over while children were running, follow its rollover successor
    while (cursor && cursor.status === "closed") {
      const current: SessionRecord = cursor;
      const successor: SessionRecord | undefined = this.orchestrator
        .listChildSessions(current.id)
        .find(
          (s) =>
            s.id !== childSessionId &&
            s.botId === current.botId &&
            s.delegationDepth === current.delegationDepth,
        );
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
    // Filter silent NO_REPLY sentinel so silent child turns never trigger noisy parent wakeups
    if (status === "succeeded" && isSilentNoReply(summaryText)) {
      return;
    }
    const parent = this.resolveActiveParentSession(childSessionId);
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
    });

    this.flushQueuedChildReportsIfIdle(parent.id);
  }

  private flushQueuedChildReportsIfIdle(parentSessionId: string): void {
    const parent = this.orchestrator.getSession(parentSessionId);
    if (!parent || parent.status !== "idle") return;

    const reports = this.orchestrator.drainPendingChildReports(parent.id);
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
      (parentBot?.homeDir?.trim() || undefined) ??
      this.defaultCwd ??
      process.cwd();

    try {
      this.orchestrator.submitTurn({
        callerId: "hub:child_wakeup",
        requestId: `wake_${parent.id}_${reports[reports.length - 1]!.id}`,
        sessionId: parent.id,
        userPrompt: combinedPrompt,
        cwd,
        useSandbox: this.defaultUseSandbox,
        eventKind: "child_report",
        eventMeta: {
          reports: reports.map((r) => ({
            childSessionId: r.childSessionId,
            botName: r.botName,
            status: r.status,
            summaryText: r.summaryText,
          })),
        },
      });
    } catch {
      // Parent may have hit token budget or been closed concurrently; skip safely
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
          const card = buildApprovalCard(convKey, req, threadKey);
          this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
            ...card,
            ...(channelMeta ? { channelMeta } : {}),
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

        // 3. Parent-child async wakeup + drain any child reports queued while this session was running
        this.handleChildSessionTerminalEvent(evt.sessionId, "succeeded", finalText);
        this.flushQueuedChildReportsIfIdle(evt.sessionId);
        return;
      }

      if (evt.kind === "error") {
        const payload = evt.payload as { message?: string; code?: string };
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
        this.handleChildSessionTerminalEvent(evt.sessionId, "failed", msg);
        this.flushQueuedChildReportsIfIdle(evt.sessionId);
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
      let sessionId = job.sessionId;
      let cwd = job.cwd;
      if (!sessionId) {
        const bot =
          (job.botId ? this.orchestrator.getBot(job.botId) : null) ??
          this.orchestrator.listBots()[0];
        if (!bot) return {};
        const created = this.orchestrator.createSession({
          botId: bot.id,
          entityKey: `cron:${job.id}`,
          title: `定时任务 · ${job.name}`,
          source: "cron",
        });
        sessionId = created.id;
        cwd = cwd ?? bot.homeDir;
      }
      const receipt = this.orchestrator.submitTurn({
        callerId: `cron:${job.id}`,
        requestId: opts?.manual
          ? `${job.id}_manual_${randomUUID().slice(0, 8)}`
          : `${job.id}_${Math.floor(now.getTime() / 60_000)}`,
        sessionId,
        cwd: cwd ?? process.cwd(),
        userPrompt: job.prompt,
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
        payload.systemPrompt = compiled.systemPromptSection;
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
      if (!this.isNodeConnected(effect.target)) return {};
      await this.callNodeRpc(effect.target, "session.cancel", effect.payload, {
        priority: "control",
        timeoutMs: 10_000,
      }).catch(() => undefined);
      return {};
    });

    this.outbox.register("policy.approval_resolve", async (effect) => {
      if (!this.isNodeConnected(effect.target)) return {};
      await this.callNodeRpc(effect.target, "policy.approval_resolve", effect.payload, {
        priority: "control",
        timeoutMs: 10_000,
      });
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

  private handleNodeSocket(ws: WebSocket, upgradeAuthHeader?: string): void {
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
          const e = msg.error as { message?: string };
          pending.reject(new Error(e.message ?? "Remote node RPC error"));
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
        this.orchestrator.upsertNode({
          id: reg.data.nodeId,
          name: reg.data.name,
          platform: reg.data.platform,
          arch: reg.data.arch,
          publicKey: expectedPubKey,
          capabilities: reg.data.capabilities,
          allowedRoots: reg.data.allowedRoots,
          status: "online",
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
        return;
      }

      // 3. Authenticated Node notifications
      switch (frame.method) {
        case "node.heartbeat": {
          const hb = NodeHeartbeatParamsSchema.safeParse(frame.params);
          if (hb.success) {
            // Always record Hub-side monotonic wall clock so cross-machine clock skew never expires healthy nodes
            this.orchestrator.touchNodeHeartbeat(authedNodeId);
          }
          break;
        }
        case "session.event": {
          const push = SessionEventPushSchema.safeParse(frame.params);
          if (push.success) {
            const worktreePath = (frame.params as { worktreePath?: string } | undefined)?.worktreePath;
            this.orchestrator.ingestTurnEvent({
              sessionId: push.data.sessionId,
              runId: push.data.runId,
              generation: push.data.generation,
              event: push.data.event,
              worktreePath,
            });
          }
          break;
        }
        case "policy.approval_request": {
          const req = ApprovalRequestSchema.safeParse(frame.params);
          if (req.success) {
            this.orchestrator.recordApprovalRequest(req.data);
          }
          break;
        }
        case "browser.stream_frame": {
          const parsed = BrowserStreamFrameSchema.safeParse(frame.params);
          if (parsed.success) {
            const key = `${authedNodeId}::${parsed.data.profileId}`;
            const clients = this.browserClients.get(key);
            if (clients && clients.size > 0) {
              const rawStr = JSON.stringify(parsed.data);
              for (const clientWs of clients) {
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(rawStr);
                }
              }
            }
          }
          break;
        }
        case "browser.stream_closed": {
          const profileId = (frame.params as { profileId?: string } | undefined)?.profileId;
          if (profileId) {
            const key = `${authedNodeId}::${profileId}`;
            const clients = this.browserClients.get(key);
            if (clients) {
              for (const clientWs of clients) {
                if (clientWs.readyState === clientWs.OPEN) {
                  clientWs.send(JSON.stringify({ type: "stream_closed", profileId }));
                }
              }
            }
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
        this.rejectPendingRpcsForNode(authedNodeId, `Node ${authedNodeId} disconnected`);
      }
    });
  }

  private handleUiSocket(ws: WebSocket): void {
    this.uiClients.add(ws);
    ws.send(
      JSON.stringify({
        scope: "system",
        event: {
          type: "hello",
          connectedNodes: [...this.nodes.keys()],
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

  private broadcastUi(payload: unknown): void {
    if (this.uiClients.size === 0) return;
    const raw = JSON.stringify(payload);
    for (const ws of this.uiClients) {
      if (ws.readyState === ws.OPEN) {
        ws.send(raw);
      }
    }
  }

  /**
   * Pure pass-through Browser Takeover WS proxy (`/ws/browser/:nodeId/:profileId`):
   * - STRICTLY NEVER fabricates synthetic `ack`!
   * - Only forwards `{ type: "ack", seq }` received from the Web `<canvas>` after painting.
   * - Relays mouse/keyboard/touch and Chinese IME `insert_text` straight to the target NodeAgent.
   */
  private async handleBrowserProxySocket(
    ws: WebSocket,
    nodeId: string,
    profileId: string,
    maxFps: number,
  ): Promise<void> {
    if (!this.isNodeConnected(nodeId)) {
      ws.send(JSON.stringify({ type: "error", message: `Node ${nodeId} is offline` }));
      ws.close(4004, "Node offline");
      return;
    }

    const key = `${nodeId}::${profileId}`;
    let clients = this.browserClients.get(key);
    const isFirst = !clients || clients.size === 0;
    if (!clients) {
      clients = new Set<WebSocket>();
      this.browserClients.set(key, clients);
    }
    clients.add(ws);

    ws.on("message", (raw) => {
      let msg: Record<string, unknown>;
      try {
        msg = JSON.parse(raw.toString("utf-8")) as Record<string, unknown>;
      } catch {
        return;
      }

      if (msg.type === "ack" && typeof msg.seq === "number") {
        // Real end-to-end ack from Web <canvas> -> Hub -> NodeAgent -> agent-browser
        this.sendNodeNotification(nodeId, "browser.stream_ack", { profileId, seq: msg.seq }, "control");
        return;
      }

      const inputParsed = BrowserInputEventSchema.safeParse(msg);
      if (inputParsed.success) {
        void this.callNodeRpc(
          nodeId,
          "browser.stream_input",
          { profileId, event: inputParsed.data },
          { priority: "control", timeoutMs: 10_000 },
        ).catch(() => undefined);
      }
    });

    const cleanup = () => {
      const set = this.browserClients.get(key);
      if (!set) return;
      set.delete(ws);
      if (set.size === 0) {
        this.browserClients.delete(key);
        if (this.isNodeConnected(nodeId)) {
          void this.callNodeRpc(nodeId, "browser.stream_stop", { profileId }, { priority: "control", timeoutMs: 5000 }).catch(
            () => undefined,
          );
        }
      }
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    if (isFirst) {
      try {
        const started = await this.callNodeRpc<{ profileId: string; streamPort: number }>(
          nodeId,
          "browser.stream_start",
          { profileId, maxFps },
          { priority: "control", timeoutMs: 25_000 },
        );
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "stream_ready", ...started }));
        }
      } catch (err) {
        if (ws.readyState === ws.OPEN) {
          ws.send(JSON.stringify({ type: "error", message: err instanceof Error ? err.message : String(err) }));
          ws.close(1011, "Stream start failed");
        }
        cleanup();
      }
    } else if (ws.readyState === ws.OPEN) {
      ws.send(JSON.stringify({ type: "stream_ready", profileId }));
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

  private async fetchLatestUpdateManifest(force = false): Promise<CachedLatestUpdate & { cached: boolean }> {
    const now = Date.now();
    if (!force && this.cachedLatestUpdate && now - this.cachedLatestUpdate.fetchedAt < UPDATE_CACHE_TTL_MS) {
      return { ...this.cachedLatestUpdate, cached: true };
    }

    if (!this.inFlightUpdateFetch) {
      this.inFlightUpdateFetch = (async () => {
        const res = await fetch(this.updateManifestUrl, {
          headers: { accept: "application/json" },
          signal: AbortSignal.timeout(8_000),
        });
        if (!res.ok) {
          throw new Error(`Updater manifest returned HTTP ${res.status}`);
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
        this.cachedLatestUpdate = entry;
        return entry;
      })().finally(() => {
        this.inFlightUpdateFetch = null;
      });
    }

    const fresh = await this.inFlightUpdateFetch;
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
      // Best-effort cancel any active runs on connected nodes before removing bot sessions
      for (const s of this.orchestrator.listSessions()) {
        if (s.botId !== existing.id) continue;
        const active = this.orchestrator.getActiveRun(s.id);
        if (active && this.isNodeConnected(active.nodeId)) {
          this.sendNodeNotification(
            active.nodeId,
            "session.cancel",
            { sessionId: s.id, runId: active.runId, newGeneration: active.generation + 1, reason: "bot_deleted" },
            "control",
          );
        }
      }
      const res = this.orchestrator.deleteBot(existing.id);
      return c.json({ deleted: res.deleted, botId: res.botId });
    });

    app.get("/api/v1/sessions/search", (c) => {
      const q = c.req.query("q") ?? "";
      const limit = Number(c.req.query("limit") ?? 20);
      return c.json({ hits: this.orchestrator.searchSessionEvents(q, limit) });
    });

    app.get("/api/v1/sessions", (c) => {
      const archivedParam = c.req.query("archived");
      const archived =
        archivedParam === "true" || archivedParam === "1"
          ? true
          : archivedParam === "false" || archivedParam === "0"
            ? false
            : undefined;
      return c.json({ sessions: this.orchestrator.listSessions(archived !== undefined ? { archived } : undefined) });
    });

    app.post("/api/v1/sessions", async (c) => {
      try {
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["createSession"]>[0];
        const session = this.orchestrator.createSession(body);
        return c.json({ session }, 201);
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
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
        const parsed = SessionUpdateInputSchema.parse(raw);
        const session = this.orchestrator.updateSession(sessionId, parsed);
        if (!session) {
          return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
        }
        return c.json({ session });
      } catch (err) {
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
        throw err;
      }
    });

    app.delete("/api/v1/sessions/:id", (c) => {
      const sessionId = c.req.param("id");
      const active = this.orchestrator.getActiveRun(sessionId);
      if (active && this.isNodeConnected(active.nodeId)) {
        this.sendNodeNotification(
          active.nodeId,
          "session.cancel",
          { sessionId, runId: active.runId, newGeneration: active.generation + 1, reason: "session_deleted" },
          "control",
        );
      }
      const res = this.orchestrator.deleteSession(sessionId);
      if (!res.deleted) {
        return c.json({ error: "SESSION_NOT_FOUND", message: `Unknown session: ${sessionId}` }, 404);
      }
      return c.json(res);
    });

    app.post("/api/v1/sessions/:id/turns", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const body = (await c.req.json()) as {
          userPrompt: string;
          cwd?: string;
          systemPrompt?: string;
          permissionLevel?: "L0" | "L1" | "L2";
          acpPermissionPolicy?: AcpPermissionPolicy;
          artifacts?: unknown[];
          mcpServers?: McpServerConfig[];
          useSandbox?: boolean;
        };
        const callerId = c.req.header("x-caller-id") ?? "http";
        const requestId = c.req.header("idempotency-key") ?? randomUUID();
        const reqBaseUrl = this.resolveRequestBaseUrl({
          host: c.req.header("host"),
          xForwardedProto: c.req.header("x-forwarded-proto"),
        });
        const resolvedArtifacts = this.resolveTurnArtifacts(body.artifacts, reqBaseUrl);
        const validatedMcpServers =
          Array.isArray(body.mcpServers) && body.mcpServers.length > 0
            ? body.mcpServers.map((srv) => McpServerConfigSchema.parse(srv))
            : undefined;
        const validatedAcpPolicy =
          body.acpPermissionPolicy !== undefined
            ? AcpPermissionPolicySchema.parse(body.acpPermissionPolicy)
            : undefined;

        const receipt = this.orchestrator.submitTurn({
          callerId,
          requestId,
          sessionId,
          userPrompt: body.userPrompt,
          cwd: body.cwd,
          systemPrompt: body.systemPrompt,
          artifacts: resolvedArtifacts,
          permissionLevel: body.permissionLevel,
          acpPermissionPolicy: validatedAcpPolicy,
          mcpServers: validatedMcpServers,
          useSandbox: body.useSandbox ?? this.defaultUseSandbox,
        });
        return c.json(receipt, 202);
      } catch (err) {
        if (err instanceof IdempotencyConflictError) {
          return c.json({ error: "IDEMPOTENCY_CONFLICT", message: err.message }, 409);
        }
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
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
      const res = this.orchestrator.cancelSessionTree(sessionId, body.reason);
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
      const rawTail = c.req.query("tail");
      const includeSuperseded =
        c.req.query("includeSuperseded") === "1" || c.req.query("includeSuperseded") === "true";
      const limit = rawLimit !== undefined ? Number(rawLimit) : undefined;
      const afterSeq = rawAfterSeq !== undefined ? Number(rawAfterSeq) : undefined;
      const tail = rawTail !== undefined ? Number(rawTail) : undefined;
      return c.json({
        session: this.orchestrator.getSession(sessionId),
        events: this.orchestrator.listSessionEvents(sessionId, {
          ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
          ...(afterSeq !== undefined && Number.isFinite(afterSeq) ? { afterSeq } : {}),
          ...(tail !== undefined && Number.isFinite(tail) ? { tail } : {}),
          ...(includeSuperseded ? { includeSuperseded: true } : {}),
        }),
      });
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

    // Unified "Needs You" Inbox (L2 approvals + knowledge drafts + offline nodes + failed jobs)
    app.get("/api/v1/inbox", (c) => {
      const pendingApprovals = this.orchestrator.listPendingApprovals(50);
      const pendingDrafts = this.orchestrator.listSkillDrafts("proposed");
      const offlineNodes = this.orchestrator.listNodes().filter((n) => n.status !== "online");
      const failedJobs = this.orchestrator.listRecentFailedJobs(15);
      return c.json({
        generatedAt: Date.now(),
        pendingApprovals,
        pendingDrafts,
        offlineNodes,
        failedJobs,
        totalCount: pendingApprovals.length + pendingDrafts.length + offlineNodes.length,
      });
    });

    app.get("/api/v1/drafts", (c) => {
      const status = c.req.query("status") as SkillDraft["status"] | undefined;
      return c.json({ drafts: this.orchestrator.listSkillDrafts(status) });
    });

    app.post("/api/v1/drafts", async (c) => {
      try {
        const body = (await c.req.json()) as {
          kind: SkillDraft["kind"];
          sourceSession: string;
          title: string;
          contentMd: string;
        };
        assertNoSecrets(body.contentMd);
        const draft = this.orchestrator.createSkillDraft(body);
        return c.json({ draft }, 201);
      } catch (err) {
        if (err instanceof KnowledgeGuardError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    app.post("/api/v1/drafts/:id/review", async (c) => {
      const draftId = c.req.param("id");
      const body = (await c.req.json()) as { approve: boolean; removeInvariantIds?: string[] };
      const res = await this.reviewAndApplySkillDraft({
        draftId,
        approve: Boolean(body.approve),
        removeInvariantIds: body.removeInvariantIds,
      });
      if (res.status === "not_found") return c.json(res, 404);
      if (res.status === "validation_failed") return c.json(res, 400);
      return c.json(res);
    });

    // Hub Cron API
    app.get("/api/v1/cron", (c) => c.json({ jobs: this.orchestrator.listCronJobs() }));

    app.post("/api/v1/cron", async (c) => {
      try {
        const body = (await c.req.json()) as Parameters<CoreOrchestrator["createCronJob"]>[0];
        const job = this.orchestrator.createCronJob(body);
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
      try {
        const latest = await this.fetchLatestUpdateManifest(force);
        return c.json(latest);
      } catch (err) {
        return c.json(
          {
            error: "UPDATE_CHECK_FAILED",
            message: err instanceof Error ? err.message : String(err),
          },
          502,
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
      return c.json({ hits: this.orchestrator.searchHistory(q, limit) });
    });

    app.post("/api/v1/artifacts", async (c) => {
      const mimeType = c.req.header("content-type") ?? "application/octet-stream";
      const sessionId = c.req.header("x-session-id");
      const buf = Buffer.from(await c.req.arrayBuffer());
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
      return new Response(new Uint8Array(found.data), {
        status: 200,
        headers: { "content-type": found.meta.mimeType },
      });
    });

    // ---------- Phase 3: Native Observatory ----------

    app.get("/api/v1/observatory", (c) => c.json(this.orchestrator.getObservatoryOverview()));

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
      const sessionId = c.req.param("id");
      const sess = this.orchestrator.getSession(sessionId);
      if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
      const worktreePath = c.req.query("worktreePath") || sess.worktreePath || "";
      const modeParam = c.req.query("mode");
      const baseParam = c.req.query("base") ?? undefined;
      const fromRef = c.req.query("from") ?? "";
      const toRef = c.req.query("to") ?? "";
      if (!worktreePath) {
        return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
      }
      if (modeParam || toRef === "WORKING_TREE") {
        const mode = modeParam
          ? WorktreeLiveDiffModeSchema.parse(modeParam)
          : fromRef && fromRef !== "HEAD"
            ? "vs_base"
            : "working_tree";
        const baseRef = baseParam || (mode === "vs_base" && fromRef ? fromRef : undefined);
        const res = await this.callNodeRpc(
          sess.nodeId,
          "worktree.live_diff",
          { worktreePath, mode, ...(baseRef ? { baseRef } : {}) },
          { priority: "normal", timeoutMs: 20_000 },
        );
        return c.json(res);
      }
      if (!fromRef || !toRef) {
        return c.json({ error: "MISSING_DIFF_PARAMS" }, 400);
      }
      const res = await this.callNodeRpc(
        sess.nodeId,
        "worktree.diff",
        { worktreePath, fromRef, toRef },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    });

    app.post("/api/v1/sessions/:id/rollback", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const sess = this.orchestrator.getSession(sessionId);
        if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
        const body = (await c.req.json()) as {
          targetTurnIndex: number;
          refName?: string;
          worktreePath?: string;
          supportsNativeRollback?: boolean;
        };
        if (!Number.isInteger(body.targetTurnIndex) || body.targetTurnIndex < 0) {
          return c.json(
            { error: "INVALID_ROLLBACK_TARGET", message: "targetTurnIndex must be an integer >= 0" },
            400,
          );
        }
        const refName =
          body.refName?.trim() || (body.targetTurnIndex === 0 ? "HEAD" : "");
        if (!refName) {
          return c.json({ error: "MISSING_REF_NAME", message: "refName is required when targetTurnIndex > 0" }, 400);
        }
        const worktreePath = body.worktreePath?.trim() || sess.worktreePath || "";
        if (!worktreePath) {
          return c.json({ error: "MISSING_WORKTREE_PATH", message: "worktreePath is required for rollback" }, 400);
        }
        const restored = await this.callNodeRpc<{
          restoredFiles?: number;
          removedExtraFiles?: string[];
          prunedCheckpoints?: number;
        }>(
          sess.nodeId,
          "worktree.restore",
          {
            worktreePath,
            refName,
            sessionId,
            pruneAfterTurn: body.targetTurnIndex,
          },
          { priority: "control", timeoutMs: 30_000 },
        );
        const prep = this.orchestrator.prepareRollback({
          sessionId,
          targetTurn: body.targetTurnIndex,
          supportsNativeRollback: body.supportsNativeRollback ?? false,
          refName,
          restoredFiles: restored.restoredFiles,
          removedExtraFiles: restored.removedExtraFiles,
        });
        return c.json({ ok: true, restored, rollback: prep });
      } catch (err) {
        if (err instanceof GuardrailError) {
          return c.json({ error: err.code, message: err.message }, 400);
        }
        throw err;
      }
    });

    // ---------- Projects / Git Repositories Registry ----------

    app.get("/api/v1/projects", (c) => {
      const nodesById = new Map(this.orchestrator.listNodes().map((n) => [n.id, n]));
      const sessions = this.orchestrator.listSessions();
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
      return c.json({ projects });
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
        const botId =
          parsed.botId ||
          project.defaultBotId ||
          this.orchestrator.listBots().find((b) => b.defaultNodeId === project.nodeId)?.id ||
          this.orchestrator.listBots()[0]?.id;
        if (!botId) {
          return c.json({ error: "BOT_NOT_FOUND", message: "No bot configured for project session" }, 400);
        }

        let worktreeId = `wt_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
        let worktreePath = project.repoPath;
        let branchName = parsed.branch ?? project.defaultBranch;
        let worktreeInfo: Record<string, unknown> | undefined;

        if (parsed.mode === "new_worktree") {
          if (!this.isNodeConnected(project.nodeId)) {
            return c.json(
              { error: "NODE_OFFLINE", message: `Target node "${project.nodeId}" is offline; cannot create worktree.` },
              503,
            );
          }
          const branch =
            parsed.branch?.trim() ||
            `nous/${slugifyBranchSegment(parsed.title ?? "thread")}-${randomUUID().slice(0, 6)}`;
          const baseRef = parsed.baseRef?.trim() || project.defaultBranch;
          let targetWorktreePath = parsed.worktreePath?.trim();
          if (!targetWorktreePath) {
            const parentDir = dirnameRemotePath(node.platform, project.repoPath);
            const wtFolder = `${slugifyBranchSegment(project.name)}-${slugifyBranchSegment(branch)}`;
            if (isUnderRemoteRoot(node.platform, parentDir, node.allowedRoots)) {
              targetWorktreePath = joinRemotePath(node.platform, parentDir, ".nous-worktrees", wtFolder);
            } else {
              targetWorktreePath = joinRemotePath(node.platform, project.repoPath, ".nous-worktrees", wtFolder);
            }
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
          worktreePath = created.worktreePath;
          branchName = created.branch;
          worktreeInfo = created;
        } else if (parsed.mode === "existing_worktree") {
          const targetPath = parsed.worktreePath?.trim();
          if (!targetPath) {
            return c.json(
              { error: "MISSING_WORKTREE_PATH", message: "worktreePath is required for existing_worktree mode" },
              400,
            );
          }
          if (!isUnderRemoteRoot(node.platform, targetPath, node.allowedRoots)) {
            return c.json(
              {
                error: "PATH_OUTSIDE_ALLOWED_ROOTS",
                message: `Worktree path "${targetPath}" is outside allowedRoots for node "${node.id}".`,
              },
              400,
            );
          }
          worktreePath = targetPath;
          worktreeId = `wt_ext_${randomUUID().replaceAll("-", "").slice(0, 10)}`;
          if (this.isNodeConnected(project.nodeId)) {
            const liveStatus = await this.callNodeRpc<{ branch?: string; headOid?: string }>(
              project.nodeId,
              "worktree.status",
              { worktreePath: targetPath },
              { priority: "normal", timeoutMs: 10_000 },
            ).catch(() => null);
            if (liveStatus?.branch) {
              branchName = liveStatus.branch;
            }
          }
        } else {
          worktreeId = `wt_main_${project.id}`;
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
        }

        const session = this.orchestrator.createSession({
          botId,
          nodeId: project.nodeId,
          projectId: project.id,
          worktreeId,
          worktreePath,
          branchName,
          title: parsed.title ?? `${project.name} · ${branchName}`,
          source: parsed.source ?? "desktop",
        });

        return c.json({ session, project, ...(worktreeInfo ? { worktree: worktreeInfo } : {}) }, 201);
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
      const res = await this.callNodeRpc(
        nodeId,
        "worktree.status",
        { worktreePath },
        { priority: "normal", timeoutMs: 15_000 },
      );
      return c.json(res);
    });

    app.get("/api/v1/nodes/:nodeId/worktrees/live-diff", async (c) => {
      try {
        const nodeId = c.req.param("nodeId");
        const worktreePath = c.req.query("worktreePath")?.trim() ?? "";
        if (!worktreePath) {
          return c.json({ error: "MISSING_WORKTREE_PATH", message: "worktreePath query parameter is required" }, 400);
        }
        const mode = WorktreeLiveDiffModeSchema.parse(c.req.query("mode") ?? "working_tree");
        const baseRef = c.req.query("base")?.trim() || undefined;
        const res = await this.callNodeRpc(
          nodeId,
          "worktree.live_diff",
          { worktreePath, mode, ...(baseRef ? { baseRef } : {}) },
          { priority: "normal", timeoutMs: 20_000 },
        );
        return c.json(res);
      } catch (err) {
        if (err instanceof Error && err.name === "ZodError") {
          return c.json({ error: "VALIDATION_ERROR", message: err.message }, 400);
        }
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

    // ---------- Phase 3: Browser Engine (agent-browser) Leases & SSO Probes ----------

    app.post("/api/v1/nodes/:nodeId/browser/lease", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = BrowserLeaseRequestSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "browser.acquire", body, { timeoutMs: 45_000 });
      return c.json(res, 201);
    });

    app.post("/api/v1/nodes/:nodeId/browser/action", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = BrowserActionParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "browser.action", body, { timeoutMs: 45_000 });
      return c.json(res);
    });

    app.delete("/api/v1/nodes/:nodeId/browser/lease/:leaseId", async (c) => {
      const nodeId = c.req.param("nodeId");
      const leaseId = c.req.param("leaseId");
      const res = await this.callNodeRpc(nodeId, "browser.release", { leaseId }, { timeoutMs: 15_000 });
      return c.json(res);
    });

    app.post("/api/v1/nodes/:nodeId/browser/sso-probe", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = BrowserSsoProbeParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "browser.sso_probe", body, { timeoutMs: 45_000 });
      return c.json(res);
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
