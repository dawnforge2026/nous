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
  ApprovalRequestSchema,
  ApprovalResolutionSchema,
  BrowserActionParamsSchema,
  BrowserInputEventSchema,
  BrowserLeaseRequestSchema,
  BrowserSsoProbeParamsSchema,
  BrowserStreamFrameSchema,
  HostExecParamsSchema,
  NodeHeartbeatParamsSchema,
  NodeRegisterParamsSchema,
  OutboundResponseSchema,
  PtyRunParamsSchema,
  PtyWriteParamsSchema,
  RpcFrameSchema,
  SessionEventPushSchema,
  WorktreeCreateParamsSchema,
  WorktreeListParamsSchema,
  WorktreeRemoveParamsSchema,
  type ApprovalRequest,
  type ChannelRouteRule,
  type CronJob,
  type McpServerConfig,
  type OutboundResponse,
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
}

interface ConnectedNode {
  nodeId: string;
  ws: WebSocket;
  controlQueue: string[];
  normalQueue: string[];
  streamQueue: string[];
  flushing: boolean;
}

interface PendingRpc {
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

/**
 * Single-authority Hub server:
 * - Hono HTTP control API + HMAC-signed Artifact Store + session-scoped MCP-over-ACP HTTP gateway
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth + non-loopback pairing guard
 * - Real-time UI event WS (`/ws/ui`) + end-to-end real-`ack` Browser Stream proxy (`/ws/browser/:nodeId/:profileId`)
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
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly uiClients = new Set<WebSocket>();
  /** Key: `${nodeId}::${profileId}` -> set of Web PWA browser takeover sockets */
  private readonly browserClients = new Map<string, Set<WebSocket>>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly sessionLastCwd = new Map<string, string>();
  private readonly nodeEnrollTokens = new Map<string, NodeEnrollTokenRecord>();
  private readonly trustedKeys: Map<string, string>;
  private readonly allowAutoEnroll: boolean;
  private readonly requireNodeEnrollToken: boolean;
  private readonly staleInflightTurnTtlMs: number;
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
    const rawPublicBase = opts.publicBaseUrl ?? process.env.NOUS_PUBLIC_BASE_URL;
    this.configuredPublicBaseUrl = rawPublicBase?.trim()
      ? rawPublicBase.trim().replace(/\/+$/, "")
      : undefined;
    this.requestedPort = opts.port ?? 0;
    this.allowAutoEnroll = opts.allowAutoEnroll ?? true;
    this.requireNodeEnrollToken = opts.requireNodeEnrollToken ?? !isLoopbackBindHost(this.host);
    this.staleInflightTurnTtlMs = opts.staleInflightTurnTtlMs ?? 5 * 60_000;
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
          this.orchestrator.submitTurn({
            callerId,
            requestId,
            sessionId,
            cwd,
            userPrompt,
            artifacts: attachments,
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
        onTrigger: (job, now) => this.executeCronJob(job, now),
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

      socket.destroy();
    });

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
          const evts = this.orchestrator.listSessionEvents(s.id, 200);
          const lastFinal = [...evts].reverse().find((e) => e.kind === "assistant_final");
          const lastErr = [...evts].reverse().find((e) => e.kind === "error");
          const lastSummary = lastFinal
            ? String((lastFinal.payload as { finalText?: string }).finalText ?? "").slice(0, 800)
            : lastErr
              ? `ERROR: ${String((lastErr.payload as { message?: string }).message ?? "")}`
              : null;
          return {
            sessionId: s.id,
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
          this.orchestrator.enqueueChannelOutbound(
            evt.sessionId,
            b.channelId,
            evt.generation,
            buildApprovalCard(convKey, req, threadKey),
          );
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
            this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
              conversationKey: convKey,
              threadKey,
              markdown: finalText,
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
          this.orchestrator.enqueueChannelOutbound(evt.sessionId, b.channelId, evt.generation, {
            conversationKey: convKey,
            threadKey,
            markdown: `⚠️ Turn failed: ${msg}`,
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
      this.orchestrator.enqueueChannelOutbound(
        sessionId,
        b.channelId,
        generation,
        buildSkillDraftCard(convKey, draft, threadKey),
      );
    }
  }

  private async executeCronJob(job: CronJob, now: Date): Promise<void> {
    if (job.kind === "compaction") {
      this.orchestrator.compactColdToolResults(30 * 24 * 60 * 60 * 1000, now.getTime());
      return;
    }
    if (job.kind === "turn" && job.prompt) {
      let sessionId = job.sessionId;
      let cwd = job.cwd;
      if (!sessionId) {
        const bot =
          (job.botId ? this.orchestrator.getBot(job.botId) : null) ??
          this.orchestrator.listBots()[0];
        if (!bot) return;
        const created = this.orchestrator.createSession({ botId: bot.id, entityKey: `cron:${job.id}` });
        sessionId = created.id;
        cwd = cwd ?? bot.homeDir;
      }
      this.orchestrator.submitTurn({
        callerId: `cron:${job.id}`,
        requestId: `${job.id}_${Math.floor(now.getTime() / 60_000)}`,
        sessionId,
        cwd: cwd ?? process.cwd(),
        userPrompt: job.prompt,
        useSandbox: this.defaultUseSandbox,
      });
    }
  }

  // ---------- Outbox Handlers ----------

  private registerOutboxHandlers(): void {
    this.outbox.register("node.run_turn", async (effect) => {
      const payload = { ...(effect.payload as Record<string, unknown>) };
      // Inject session-scoped Hub MCP server (credential-isolated!) + per-Bot L1/L2/L3-index context
      if (this.boundPort > 0 || this.configuredPublicBaseUrl) {
        const existingMcp = Array.isArray(payload.mcpServers)
          ? (payload.mcpServers as McpServerConfig[])
          : [];
        if (!existingMcp.some((m) => m.name === "nous-hub")) {
          payload.mcpServers = [...existingMcp, this.buildSessionMcpConfig(effect.sessionId)];
        }
        const existingDomains = Array.isArray(payload.allowedDomains)
          ? (payload.allowedDomains as string[])
          : [];
        let hubHostname = isWildcardBindHost(this.host) ? "127.0.0.1" : this.host;
        try {
          hubHostname = new URL(this.baseUrl).hostname;
        } catch {
          // Keep normalized fallback
        }
        if (hubHostname && !isWildcardBindHost(hubHostname) && !existingDomains.includes(hubHostname)) {
          payload.allowedDomains = [...existingDomains, hubHostname];
        }
      }
      if (!payload.systemPrompt) {
        const target = this.resolveSessionBotTarget(effect.sessionId);
        payload.systemPrompt = this.knowledge.compileTurnContext(target).systemPromptSection;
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

    ws.on("message", (raw) => {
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
        this.nodes.set(authedNodeId, {
          nodeId: authedNodeId,
          ws,
          controlQueue: [],
          normalQueue: [],
          streamQueue: [],
          flushing: false,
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
            this.orchestrator.touchNodeHeartbeat(authedNodeId, hb.data.timestamp);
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
        default:
          break;
      }
    });

    ws.on("close", () => {
      if (authedNodeId && this.nodes.get(authedNodeId)?.ws === ws) {
        this.nodes.delete(authedNodeId);
        this.orchestrator.markNodeOffline(authedNodeId);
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
          c.header("Access-Control-Allow-Methods", "GET,POST,PUT,DELETE,OPTIONS");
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
        throw err;
      }
    });

    app.get("/api/v1/sessions", (c) => c.json({ sessions: this.orchestrator.listSessions() }));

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

    app.post("/api/v1/sessions/:id/turns", async (c) => {
      try {
        const sessionId = c.req.param("id");
        const body = (await c.req.json()) as {
          userPrompt: string;
          cwd: string;
          systemPrompt?: string;
          permissionLevel?: "L0" | "L1" | "L2";
          useSandbox?: boolean;
        };
        const callerId = c.req.header("x-caller-id") ?? "http";
        const requestId = c.req.header("idempotency-key") ?? randomUUID();

        const receipt = this.orchestrator.submitTurn({
          callerId,
          requestId,
          sessionId,
          userPrompt: body.userPrompt,
          cwd: body.cwd,
          systemPrompt: body.systemPrompt,
          permissionLevel: body.permissionLevel,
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
        throw err;
      }
    });

    app.post("/api/v1/sessions/:id/steer", async (c) => {
      const sessionId = c.req.param("id");
      const body = (await c.req.json().catch(() => ({}))) as { text?: string };
      const text = typeof body.text === "string" ? body.text.trim() : "";
      if (!text) {
        return c.json({ error: "INVALID_STEER", message: "text is required" }, 400);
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
        });
      }
      return c.json({ ok: result.delivered, runId: active.runId, ...result });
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
      const limit = Number(c.req.query("limit") ?? 100);
      return c.json({
        session: this.orchestrator.getSession(sessionId),
        events: this.orchestrator.listSessionEvents(sessionId, limit),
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
      const body = (await c.req.json()) as Parameters<CoreOrchestrator["createCronJob"]>[0];
      const job = this.orchestrator.createCronJob(body);
      return c.json({ job }, 201);
    });

    app.post("/api/v1/cron/tick", async (c) => {
      const triggered = await this.cron.tick(new Date());
      return c.json({ triggered });
    });

    app.delete("/api/v1/cron/:id", (c) => {
      const ok = this.orchestrator.deleteCronJob(c.req.param("id"));
      return c.json({ deleted: ok });
    });

    app.post("/api/v1/nodes/:nodeId/exec", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = HostExecParamsSchema.parse({
        execId: `exec_${randomUUID().slice(0, 8)}`,
        ...(await c.req.json()),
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
      const worktreePath = c.req.query("worktreePath");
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
        .listSessionEvents(sessionId, 500)
        .filter((e) => e.kind === "checkpoint")
        .map((e) => e.payload);
      return c.json({ checkpoints: events });
    });

    app.get("/api/v1/sessions/:id/diff", async (c) => {
      const sessionId = c.req.param("id");
      const sess = this.orchestrator.getSession(sessionId);
      if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
      const worktreePath = c.req.query("worktreePath") ?? "";
      const fromRef = c.req.query("from") ?? "";
      const toRef = c.req.query("to") ?? "";
      if (!worktreePath || !fromRef || !toRef) {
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
      const sessionId = c.req.param("id");
      const sess = this.orchestrator.getSession(sessionId);
      if (!sess) return c.json({ error: "SESSION_NOT_FOUND" }, 404);
      const body = (await c.req.json()) as {
        targetTurnIndex: number;
        refName: string;
        worktreePath: string;
        supportsNativeRollback?: boolean;
      };
      const restored = await this.callNodeRpc(
        sess.nodeId,
        "worktree.restore",
        { worktreePath: body.worktreePath, refName: body.refName },
        { priority: "control", timeoutMs: 30_000 },
      );
      const prep = this.orchestrator.prepareRollback({
        sessionId,
        targetTurn: body.targetTurnIndex,
        supportsNativeRollback: body.supportsNativeRollback ?? false,
      });
      return c.json({ ok: true, restored, rollback: prep });
    });

    // ---------- Managed Git Worktrees (Node RPC Bridge) ----------

    app.post("/api/v1/nodes/:nodeId/worktrees", async (c) => {
      const nodeId = c.req.param("nodeId");
      const body = WorktreeCreateParamsSchema.parse(await c.req.json());
      const res = await this.callNodeRpc(nodeId, "worktree.create", body, {
        priority: "normal",
        timeoutMs: 30_000,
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
