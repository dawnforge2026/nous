import { randomBytes, randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  CoreDatabase,
  CoreOrchestrator,
  DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
  OUTBOX_MAX_BACKOFF_MS,
  OutboxWorker,
  type AffectedBatchParent,
  type OutboxRetryableError,
  type RetiredRunSummary,
} from "@nous/core-engine";
import {
  ApprovalRequestSchema,
  BrowserStreamEventRpcSchema,
  MobileCuaStreamClosedEventSchema,
  MobileCuaStreamFrameEventSchema,
  NodeCapabilitiesUpdateParamsSchema,
  NodeEnterDrainHandoverResultSchema,
  NodeHeartbeatParamsSchema,
  NodeRegisterParamsSchema,
  PtyStatusSnapshotParamsSchema,
  RpcFrameSchema,
  SessionEventPushSchema,
  SessionNativeMetaPushSchema,
  type ActiveRunReport,
  type ApprovalRequest,
  type ApprovalRulesConfig,
  type BrowserStreamEventRpc,
  type BrowserStreamFrame,
  type BrowserTabLease,
  type CanonicalTurnEvent,
  type MobileCuaStreamClosedEvent,
  type MobileCuaStreamFrameEvent,
  type NodeCapabilities,
  type NodeEnterDrainHandoverParams,
  type NodeHandoverStatus,
  type SessionEventPush,
  type SessionNativeMetaPush,
  type WirePriority,
} from "@nous/protocol";
import {
  createChallengeNonce,
  extractBearerToken,
  timingSafeTokenEqual,
  verifyChallengeSignature,
} from "../auth.js";
import { unwrapStreamFramePayload } from "../browser-takeover-helpers.js";
import {
  DesktopCuaHubError,
  NodeRpcError,
  type NodeTransportSecurityInfo,
} from "../desktop-cua-helpers.js";
import { MobileCuaHubError } from "../mobile-cua-helpers.js";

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

/**
 * Deterministic pre-dispatch error thrown when a node rejects `session.run_turn` because it
 * is draining for a dual-generation handover. Tagged `outboxRetryable = true` so `OutboxWorker`
 * quickly retries once the new `primary` generation completes `node.register`.
 */
export class NodeDrainingForHandoverError extends Error implements OutboxRetryableError {
  public readonly outboxRetryable = true;

  constructor(
    public readonly nodeId: string,
    public readonly outboxMaxAttempts = 10,
    public readonly outboxMaxBackoffMs = 2_000,
  ) {
    super(`Node ${nodeId} is draining for handover`);
    this.name = "NodeDrainingForHandoverError";
  }
}

export const NODE_WS_STREAM_BACKPRESSURE_BYTES = 256 * 1024; // 256 KiB
export const NODE_WS_DRAIN_POLL_MS = 16;
export const NODE_WS_AUTH_HANDSHAKE_TIMEOUT_MS = 10_000;

export interface TrackedActiveRun extends ActiveRunReport {
  trackedAt: number;
}

export interface ConnectedNode {
  nodeId: string;
  connectionGen: number;
  ws: WebSocket;
  remoteAddress?: string;
  isSecureTransport: boolean;
  isPrivateLanTransport: boolean;
  warnedPlaintextLanCua: boolean;
  draining: boolean;
  activeRuns: Map<string, TrackedActiveRun>;
  controlQueue: string[];
  normalQueue: string[];
  streamQueue: string[];
  flushing: boolean;
  drainTimer: NodeJS.Timeout | null;
  missedPongs: number;
  lastSeenAt: number;
  lastPingSentAt: number;
}

export interface PendingRpc {
  nodeId: string;
  conn: ConnectedNode;
  resolve: (result: unknown) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface NodeHandoverDrainResponse {
  ok: true;
  nodeId: string;
  draining: true;
  activeRunCount: number;
  activeRunIds: string[];
}

export interface NodeEnrollTokenRecord {
  expiresAt: number;
  maxUses: number;
  uses: number;
  note?: string;
}

export type DesktopCuaRpcMethod =
  | "computer.capabilities"
  | "computer.apps"
  | "computer.windows"
  | "computer.preflight"
  | "computer.snapshot"
  | "computer.screenshot"
  | "computer.action"
  | "computer.script"
  | "computer.flow_run"
  | "computer.flow_compile";

export type MobileCuaRpcMethod =
  | "mobile.capabilities"
  | "mobile.devices"
  | "mobile.preflight"
  | "mobile.snapshot"
  | "mobile.screenshot"
  | "mobile.action"
  | "mobile.script"
  | "mobile.flow_run"
  | "mobile.flow_compile"
  | "mobile.stream_start"
  | "mobile.stream_ack"
  | "mobile.stream_stop";

export interface EphemeralRunResolver {
  resolve: (text: string) => void;
  reject: (err: Error) => void;
  timer: NodeJS.Timeout;
}

export interface NodeTransportBridge {
  isNodeConnected(nodeId: string): boolean;
  hasControlRouteForNode?(nodeId: string): boolean;
  getNodeConnectionGeneration?(nodeId: string): number | undefined;
  listConnectedNodeIds(): string[];
  getNodeApprovalRules?(nodeId: string): ApprovalRulesConfig | undefined;
  getNodeHandoverStatus?(nodeId: string): NodeHandoverStatus;
  initiateHandoverDrain?(
    nodeId: string,
    params?: NodeEnterDrainHandoverParams,
  ): Promise<NodeHandoverDrainResponse>;
  callNodeRpc<T = unknown>(
    nodeId: string,
    method: string,
    params: unknown,
    opts?: { priority?: WirePriority; timeoutMs?: number },
  ): Promise<T>;
  sendNodeNotification(
    nodeId: string,
    method: string,
    params: unknown,
    priority?: WirePriority,
  ): boolean;
  assertDesktopCuaTransportAllowed(nodeId: string): void;
  callDesktopCuaRpc<T = unknown>(
    nodeId: string,
    method: DesktopCuaRpcMethod,
    params: unknown,
    opts?: { priority?: WirePriority; timeoutMs?: number },
  ): Promise<T>;
  assertMobileCuaTransportAllowed(nodeId: string): void;
  callMobileCuaRpc<T = unknown>(
    nodeId: string,
    method: MobileCuaRpcMethod,
    params: unknown,
    opts?: { priority?: WirePriority; timeoutMs?: number },
  ): Promise<T>;
  issueNodeEnrollToken(opts?: {
    ttlMs?: number;
    maxUses?: number;
    note?: string;
  }): { token: string; expiresAt: number; maxUses: number };
  handleNodeSocket(
    ws: WebSocket,
    upgradeAuthHeader?: string,
    transportInfo?: NodeTransportSecurityInfo,
  ): void;
  startHealthMonitor(): void;
  stopHealthMonitor(): void;
  closeAll(): void;
}

export interface NodeWsBridgeCallbacks {
  broadcastNodeStatus: (
    nodeId: string,
    status: "online" | "offline",
    extra?: {
      lastHeartbeat?: number;
      cpuLoadPct?: number | null;
      memoryUsedMb?: number | null;
      memoryTotalMb?: number | null;
      readOnlyRoots?: string[];
      agentVersion?: string | null;
      action?: string;
      offlineDismissedAt?: number | null;
    },
  ) => void;
  applyNodeCapabilitiesUpdate: (
    nodeId: string,
    capabilities: NodeCapabilities,
    timestamp?: number,
  ) => void;
  enrichIncomingTurnEvent: (sessionId: string, event: CanonicalTurnEvent) => CanonicalTurnEvent;
  handleIncomingTurnEvent?: (params: {
    sessionId: string;
    runId: string;
    generation: number;
    event: CanonicalTurnEvent;
    worktreePath?: string;
    nodeSeq?: number;
  }) => { accepted: boolean; reason?: string };
  onSessionNativeMeta?: (nodeId: string, push: SessionNativeMetaPush) => void;
  onNodeConnected?: (nodeId: string) => void;
  onNodeDisconnected?: (nodeId: string, reason: string) => void;
  sanitizeApprovalRequestForPersistence: (req: ApprovalRequest) => ApprovalRequest;
  reconcileNodeBrowserLeases: (nodeId: string, activeBrowserLeases: BrowserTabLease[]) => void;
  onBrowserStreamFrame: (nodeId: string, frame: BrowserStreamFrame) => void;
  onBrowserStreamEvent: (nodeId: string, event: BrowserStreamEventRpc) => void;
  onBrowserStreamClosed: (
    nodeId: string,
    params: { profileId: string; viewerId?: string; reason?: string },
  ) => void;
  closeBrowserViewersForNode: (nodeId: string, reason: string) => void;
  onMobileStreamFrame?: (nodeId: string, frame: MobileCuaStreamFrameEvent) => void;
  onMobileStreamClosed?: (nodeId: string, event: MobileCuaStreamClosedEvent) => void;
  closeMobileViewersForNode?: (nodeId: string, reason: string) => void;
  onPtyOutput: (nodeId: string, name: string, data: string) => void;
  onPtyExit: (nodeId: string, name: string, exitCode: number | null) => void;
  wakeAffectedBatchParents: (affected: AffectedBatchParent[] | undefined) => void;
  getLivePartialTextForReconcile?: (params: {
    sessionId: string;
    runId: string;
    generation: number;
  }) => string | null | undefined;
  onNodeReconciledRuns?: (nodeId: string, retiredRuns: RetiredRunSummary[]) => void;
}

export interface NodeWsBridgeOptions {
  coreDb: CoreDatabase;
  orchestrator: CoreOrchestrator;
  outbox: OutboxWorker;
  apiToken: string;
  trustedKeys: Map<string, string>;
  allowAutoEnroll: boolean;
  requireNodeEnrollToken: boolean;
  allowPublicInsecureCuaTransport?: boolean;
  allowInsecureDesktopCuaTransport: boolean;
  allowInsecureMobileCuaTransport: boolean;
  nodePingIntervalMs: number;
  nodeMaxMissedPongs: number;
  nodeHeartbeatTimeoutMs: number;
  ephemeralRunResolvers: Map<string, EphemeralRunResolver>;
  callbacks: NodeWsBridgeCallbacks;
}

/**
 * WebSocket implementation of `NodeTransportBridge`:
 * - Outbound-only reverse WS gateway (`/ws/node`) with Ed25519 challenge-response auth + non-loopback pairing guard
 * - Reconnect reconciliation for active runs, browser tab leases, and dead-lettered control effects
 * - 3-priority WS frame queues (`control` > `normal` > `stream`) + JSON-RPC 2.0 correlation
 * - Desktop CUA transport security guard
 */
export class NodeWsBridge implements NodeTransportBridge {
  private readonly nodes = new Map<string, ConnectedNode>();
  private readonly drainingNodes = new Map<string, Set<ConnectedNode>>();
  private readonly runOwnerConn = new Map<string, ConnectedNode>();
  private readonly approvalOwnerConn = new Map<string, { conn: ConnectedNode; runId: string }>();
  private nextConnectionGen = 0;
  private readonly nodeApprovalRules = new Map<string, ApprovalRulesConfig>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly nodeEnrollTokens = new Map<string, NodeEnrollTokenRecord>();
  private readonly ingestedDurableEventKeys = new Set<string>();
  private nodeHealthTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: NodeWsBridgeOptions) {}

  public getNodeApprovalRules(nodeId: string): ApprovalRulesConfig | undefined {
    return this.nodeApprovalRules.get(nodeId);
  }

  public isNodeConnected(nodeId: string): boolean {
    return this.nodes.has(nodeId);
  }

  public hasControlRouteForNode(nodeId: string): boolean {
    const primary = this.nodes.get(nodeId);
    if (primary && primary.ws.readyState === primary.ws.OPEN) return true;
    const drainingSet = this.drainingNodes.get(nodeId);
    if (!drainingSet) return false;
    for (const conn of drainingSet) {
      if (conn.ws.readyState === conn.ws.OPEN) return true;
    }
    return false;
  }

  public getNodeConnectionGeneration(nodeId: string): number | undefined {
    return this.nodes.get(nodeId)?.connectionGen;
  }

  public listConnectedNodeIds(): string[] {
    return [...this.nodes.keys()];
  }

  public getNodeHandoverStatus(nodeId: string): NodeHandoverStatus {
    const primary = this.nodes.get(nodeId);
    const primaryOpen = Boolean(primary && primary.ws.readyState === primary.ws.OPEN);
    const primaryConnected = Boolean(primaryOpen && !primary!.draining);
    const primaryActiveRunCount = primaryConnected ? primary!.activeRuns.size : 0;

    let drainingConnections = 0;
    let drainingActiveRunCount = 0;
    if (primaryOpen && primary!.draining) {
      drainingConnections += 1;
      drainingActiveRunCount += primary!.activeRuns.size;
    }
    const drainingSet = this.drainingNodes.get(nodeId);
    if (drainingSet) {
      for (const conn of drainingSet) {
        if (conn.ws.readyState !== conn.ws.OPEN) continue;
        drainingConnections += 1;
        drainingActiveRunCount += conn.activeRuns.size;
      }
    }

    return {
      nodeId,
      primaryConnected,
      drainingConnections,
      drainingActiveRunCount,
      primaryActiveRunCount,
    };
  }

  public async initiateHandoverDrain(
    nodeId: string,
    params: NodeEnterDrainHandoverParams = {},
  ): Promise<NodeHandoverDrainResponse> {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }
    conn.draining = true;
    const raw = await this.callConnRpc<unknown>(conn, "node.enter_drain_handover", params, {
      priority: "control",
      timeoutMs: 15_000,
    });
    const parsed = NodeEnterDrainHandoverResultSchema.parse(raw);
    const reportedSet = new Set(parsed.activeRunIds);
    for (const [runId] of [...conn.activeRuns.entries()]) {
      if (!reportedSet.has(runId)) {
        conn.activeRuns.delete(runId);
        if (this.runOwnerConn.get(runId) === conn) {
          this.runOwnerConn.delete(runId);
        }
      }
    }
    const now = Date.now();
    for (const runId of parsed.activeRunIds) {
      if (!conn.activeRuns.has(runId)) {
        conn.activeRuns.set(runId, {
          runId,
          sessionId: "",
          generation: 1,
          lastEventSeq: 0,
          trackedAt: now,
        });
      }
      this.runOwnerConn.set(runId, conn);
    }
    return {
      ok: true,
      nodeId,
      draining: true,
      activeRunCount: parsed.activeRunCount,
      activeRunIds: parsed.activeRunIds,
    };
  }

  private addDrainingConn(nodeId: string, conn: ConnectedNode): void {
    let set = this.drainingNodes.get(nodeId);
    if (!set) {
      set = new Set();
      this.drainingNodes.set(nodeId, set);
    }
    set.add(conn);
  }

  private removeDrainingConn(nodeId: string, conn: ConnectedNode): void {
    const set = this.drainingNodes.get(nodeId);
    if (!set) return;
    set.delete(conn);
    if (set.size === 0) {
      this.drainingNodes.delete(nodeId);
    }
  }

  private trackConnActiveRun(
    conn: ConnectedNode,
    run: ActiveRunReport,
    now = Date.now(),
  ): void {
    const prev = conn.activeRuns.get(run.runId);
    conn.activeRuns.set(run.runId, {
      runId: run.runId,
      sessionId: run.sessionId || prev?.sessionId || "",
      generation: run.generation || prev?.generation || 1,
      lastEventSeq: Math.max(prev?.lastEventSeq ?? 0, run.lastEventSeq),
      trackedAt: prev?.trackedAt ?? now,
    });
    this.runOwnerConn.set(run.runId, conn);
  }

  private untrackConnActiveRun(conn: ConnectedNode, runId: string): void {
    conn.activeRuns.delete(runId);
    if (this.runOwnerConn.get(runId) === conn) {
      this.runOwnerConn.delete(runId);
    }
    for (const [approvalId, entry] of [...this.approvalOwnerConn.entries()]) {
      if (entry.conn === conn && entry.runId === runId) {
        this.approvalOwnerConn.delete(approvalId);
      }
    }
  }

  private releaseConnOwnership(conn: ConnectedNode): void {
    for (const runId of conn.activeRuns.keys()) {
      if (this.runOwnerConn.get(runId) === conn) {
        this.runOwnerConn.delete(runId);
      }
    }
    conn.activeRuns.clear();
    for (const [runId, owner] of [...this.runOwnerConn.entries()]) {
      if (owner === conn) {
        this.runOwnerConn.delete(runId);
      }
    }
    for (const [approvalId, entry] of [...this.approvalOwnerConn.entries()]) {
      if (entry.conn === conn) {
        this.approvalOwnerConn.delete(approvalId);
      }
    }
  }

  private collectUnifiedActiveRuns(nodeId: string): ActiveRunReport[] {
    const merged = new Map<string, ActiveRunReport>();
    const absorb = (conn: ConnectedNode | undefined) => {
      if (!conn || conn.ws.readyState !== conn.ws.OPEN) return;
      for (const run of conn.activeRuns.values()) {
        if (!run.sessionId) continue;
        const prev = merged.get(run.runId);
        if (!prev || run.lastEventSeq > prev.lastEventSeq) {
          merged.set(run.runId, {
            runId: run.runId,
            sessionId: run.sessionId,
            generation: run.generation,
            lastEventSeq: run.lastEventSeq,
          });
        }
      }
    };
    const drainingSet = this.drainingNodes.get(nodeId);
    if (drainingSet) {
      for (const dConn of drainingSet) {
        absorb(dConn);
      }
    }
    absorb(this.nodes.get(nodeId));
    return [...merged.values()];
  }

  private resolveControlTargetConn(
    nodeId: string,
    method: string,
    params: unknown,
  ): ConnectedNode | undefined {
    const p =
      params && typeof params === "object" && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : undefined;

    const runId = typeof p?.runId === "string" && p.runId ? p.runId : undefined;
    if (runId) {
      const owner = this.runOwnerConn.get(runId);
      if (owner && owner.nodeId === nodeId && owner.ws.readyState === owner.ws.OPEN) {
        return owner;
      }
    }

    if (method === "policy.approval_resolve") {
      const approvalId =
        typeof p?.approvalId === "string" && p.approvalId ? p.approvalId : undefined;
      if (approvalId) {
        const entry = this.approvalOwnerConn.get(approvalId);
        if (entry && entry.conn.nodeId === nodeId && entry.conn.ws.readyState === entry.conn.ws.OPEN) {
          return entry.conn;
        }
      }
    }

    const sessionId = typeof p?.sessionId === "string" && p.sessionId ? p.sessionId : undefined;
    if (sessionId) {
      const generation = typeof p?.generation === "number" ? p.generation : undefined;
      const newGeneration = typeof p?.newGeneration === "number" ? p.newGeneration : undefined;
      const candidates: ConnectedNode[] = [];
      const drainingSet = this.drainingNodes.get(nodeId);
      if (drainingSet) {
        for (const dConn of drainingSet) {
          if (dConn.ws.readyState === dConn.ws.OPEN) candidates.push(dConn);
        }
      }
      const primary = this.nodes.get(nodeId);
      if (primary && primary.ws.readyState === primary.ws.OPEN) {
        candidates.push(primary);
      }

      // First pass: exact session + generation match
      for (const candidate of candidates) {
        for (const run of candidate.activeRuns.values()) {
          if (run.sessionId !== sessionId) continue;
          if (method === "session.cancel" && newGeneration !== undefined) {
            if (run.generation < newGeneration) return candidate;
          } else if (generation !== undefined) {
            if (run.generation === generation) return candidate;
          } else {
            return candidate;
          }
        }
      }
      // Second pass: session match regardless of generation
      for (const candidate of candidates) {
        for (const run of candidate.activeRuns.values()) {
          if (run.sessionId === sessionId) return candidate;
        }
      }
    }

    return this.nodes.get(nodeId);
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
    if (timingSafeTokenEqual(candidate, this.opts.apiToken)) {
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

  private warnPlaintextPrivateLanCuaOnce(conn: ConnectedNode, domain: "Desktop" | "Mobile"): void {
    if (conn.warnedPlaintextLanCua) return;
    conn.warnedPlaintextLanCua = true;
    console.warn(
      `[nous hub] WARNING: ${domain} CUA RPC over plaintext private-LAN ws:// to node "${conn.nodeId}" (remote=${conn.remoteAddress ?? "unknown"}). Ed25519 authenticates the handshake only; frames are plaintext over ws://. Recommend Tailscale/WireGuard or wss:// on untrusted Wi-Fi.`,
    );
  }

  public assertDesktopCuaTransportAllowed(nodeId: string): void {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }
    if (conn.isSecureTransport) return;
    if (conn.isPrivateLanTransport) {
      this.warnPlaintextPrivateLanCuaOnce(conn, "Desktop");
      return;
    }
    if (this.opts.allowPublicInsecureCuaTransport || this.opts.allowInsecureDesktopCuaTransport) {
      return;
    }
    throw new DesktopCuaHubError(
      "INSECURE_TRANSPORT_BLOCKED",
      `Refusing Desktop CUA RPC on public plaintext WebSocket for node "${nodeId}" (remote=${conn.remoteAddress ?? "unknown"}); connect via wss:// / TLS, loopback, or direct private-LAN / Tailscale, or explicitly enable hub.allowPublicInsecureCuaTransport (or NOUS_ALLOW_PUBLIC_INSECURE_CUA_TRANSPORT=1)`,
    );
  }

  public async callDesktopCuaRpc<T = unknown>(
    nodeId: string,
    method: DesktopCuaRpcMethod,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    if (method !== "computer.capabilities") {
      this.assertDesktopCuaTransportAllowed(nodeId);
    }
    return this.callNodeRpc<T>(nodeId, method, params, opts);
  }

  public assertMobileCuaTransportAllowed(nodeId: string): void {
    const conn = this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }
    if (conn.isSecureTransport) return;
    if (conn.isPrivateLanTransport) {
      this.warnPlaintextPrivateLanCuaOnce(conn, "Mobile");
      return;
    }
    if (this.opts.allowPublicInsecureCuaTransport || this.opts.allowInsecureMobileCuaTransport) {
      return;
    }
    throw new MobileCuaHubError(
      "INSECURE_TRANSPORT_BLOCKED",
      `Refusing Mobile CUA RPC on public plaintext WebSocket for node "${nodeId}" (remote=${conn.remoteAddress ?? "unknown"}); connect via wss:// / TLS, loopback, or direct private-LAN / Tailscale, or explicitly enable hub.allowPublicInsecureCuaTransport (or NOUS_ALLOW_PUBLIC_INSECURE_CUA_TRANSPORT=1)`,
    );
  }

  public async callMobileCuaRpc<T = unknown>(
    nodeId: string,
    method: MobileCuaRpcMethod,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    if (method !== "mobile.capabilities") {
      this.assertMobileCuaTransportAllowed(nodeId);
    }
    return this.callNodeRpc<T>(nodeId, method, params, opts);
  }

  private callConnRpc<T = unknown>(
    conn: ConnectedNode,
    method: string,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    if (conn.ws.readyState !== conn.ws.OPEN) {
      return Promise.reject(new NodeNotConnectedError(conn.nodeId));
    }

    const id = `rpc_${randomUUID().slice(0, 12)}`;
    const timeoutMs = opts.timeoutMs ?? 30_000;

    return new Promise<T>((resolveRpc, rejectRpc) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(id);
        rejectRpc(new Error(`RPC timeout (${timeoutMs}ms) calling ${method} on ${conn.nodeId}`));
      }, timeoutMs);

      this.pendingRpcs.set(id, {
        nodeId: conn.nodeId,
        conn,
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

  public async callNodeRpc<T = unknown>(
    nodeId: string,
    method: string,
    params: unknown,
    opts: { priority?: WirePriority; timeoutMs?: number } = {},
  ): Promise<T> {
    const isScopedControl =
      method === "policy.approval_resolve" ||
      method === "session.cancel" ||
      method === "session.steer";
    const conn = isScopedControl
      ? this.resolveControlTargetConn(nodeId, method, params)
      : this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) {
      throw new NodeNotConnectedError(nodeId);
    }

    let trackedRunId: string | null = null;
    if (method === "session.run_turn" && params && typeof params === "object") {
      const p = params as { runId?: unknown; sessionId?: unknown; generation?: unknown };
      if (
        typeof p.runId === "string" &&
        p.runId &&
        typeof p.sessionId === "string" &&
        p.sessionId &&
        typeof p.generation === "number"
      ) {
        trackedRunId = p.runId;
        this.trackConnActiveRun(conn, {
          runId: p.runId,
          sessionId: p.sessionId,
          generation: p.generation,
          lastEventSeq: 0,
        });
      }
    }

    try {
      const result = await this.callConnRpc<T>(conn, method, params, opts);
      if (
        trackedRunId &&
        result &&
        typeof result === "object" &&
        (result as { accepted?: unknown }).accepted === false
      ) {
        this.untrackConnActiveRun(conn, trackedRunId);
      }
      return result;
    } catch (err) {
      if (trackedRunId) {
        this.untrackConnActiveRun(conn, trackedRunId);
      }
      throw err;
    }
  }

  public sendNodeNotification(
    nodeId: string,
    method: string,
    params: unknown,
    priority: WirePriority = "normal",
  ): boolean {
    const isScopedControl =
      method === "policy.approval_resolve" ||
      method === "session.cancel" ||
      method === "session.steer";
    const conn = isScopedControl
      ? this.resolveControlTargetConn(nodeId, method, params)
      : this.nodes.get(nodeId);
    if (!conn || conn.ws.readyState !== conn.ws.OPEN) return false;
    this.enqueueFrame(
      conn,
      priority,
      JSON.stringify({ jsonrpc: "2.0", priority, method, params }),
    );
    return true;
  }

  public startHealthMonitor(): void {
    if (this.nodeHealthTimer) return;
    const healthIntervalMs =
      this.opts.nodePingIntervalMs > 0
        ? Math.min(
            this.opts.nodePingIntervalMs,
            Math.max(50, Math.floor(this.opts.nodeHeartbeatTimeoutMs / 2)),
          )
        : Math.max(50, Math.floor(this.opts.nodeHeartbeatTimeoutMs / 2));

    this.nodeHealthTimer = setInterval(() => {
      const now = Date.now();
      for (const [nodeId, conn] of [...this.nodes.entries()]) {
        if (conn.ws.readyState !== conn.ws.OPEN) {
          this.evictDeadNode(nodeId, conn, `Node ${nodeId} socket is no longer open`);
          continue;
        }
        const idleMs = now - conn.lastSeenAt;
        if (
          (this.opts.nodePingIntervalMs > 0 && conn.missedPongs >= this.opts.nodeMaxMissedPongs) ||
          idleMs > this.opts.nodeHeartbeatTimeoutMs
        ) {
          this.evictDeadNode(
            nodeId,
            conn,
            `Node ${nodeId} unresponsive (missedPongs=${conn.missedPongs}, idleMs=${idleMs})`,
          );
          continue;
        }
        if (
          this.opts.nodePingIntervalMs > 0 &&
          now - conn.lastPingSentAt >= Math.floor(this.opts.nodePingIntervalMs * 0.9)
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
      for (const [nodeId, drainingSet] of [...this.drainingNodes.entries()]) {
        for (const conn of [...drainingSet]) {
          if (conn.ws.readyState !== conn.ws.OPEN) {
            this.evictDeadDrainingConn(nodeId, conn, `Draining node ${nodeId} socket closed`);
            continue;
          }
          const idleMs = now - conn.lastSeenAt;
          if (
            (this.opts.nodePingIntervalMs > 0 && conn.missedPongs >= this.opts.nodeMaxMissedPongs) ||
            idleMs > this.opts.nodeHeartbeatTimeoutMs
          ) {
            this.evictDeadDrainingConn(
              nodeId,
              conn,
              `Draining node ${nodeId} unresponsive (missedPongs=${conn.missedPongs}, idleMs=${idleMs})`,
            );
            continue;
          }
          if (
            this.opts.nodePingIntervalMs > 0 &&
            now - conn.lastPingSentAt >= Math.floor(this.opts.nodePingIntervalMs * 0.9)
          ) {
            conn.missedPongs += 1;
            conn.lastPingSentAt = now;
            try {
              conn.ws.ping();
            } catch {
              this.evictDeadDrainingConn(nodeId, conn, `Draining node ${nodeId} ping send failed`);
            }
          }
        }
      }
      this.opts.orchestrator.expireStaleOnlineNodes(
        this.opts.nodeHeartbeatTimeoutMs,
        now,
        (id) => this.nodes.has(id),
      );
    }, healthIntervalMs);
    this.nodeHealthTimer.unref?.();
  }

  public stopHealthMonitor(): void {
    if (this.nodeHealthTimer) {
      clearInterval(this.nodeHealthTimer);
      this.nodeHealthTimer = null;
    }
  }

  public closeAll(): void {
    this.stopHealthMonitor();
    for (const p of this.pendingRpcs.values()) {
      clearTimeout(p.timer);
      p.reject(new Error("Hub shutting down"));
    }
    this.pendingRpcs.clear();

    for (const conn of this.nodes.values()) {
      if (conn.drainTimer) {
        clearTimeout(conn.drainTimer);
        conn.drainTimer = null;
      }
      conn.ws.close();
    }
    this.nodes.clear();

    for (const drainingSet of this.drainingNodes.values()) {
      for (const conn of drainingSet) {
        if (conn.drainTimer) {
          clearTimeout(conn.drainTimer);
          conn.drainTimer = null;
        }
        conn.ws.close();
      }
    }
    this.drainingNodes.clear();
    this.runOwnerConn.clear();
    this.approvalOwnerConn.clear();
  }

  private dispatchIncomingSessionEvent(push: SessionEventPush, worktreePath?: string): void {
    const isEphemeral =
      push.event.type === "text_delta" ||
      push.event.type === "thinking_delta" ||
      push.event.type === "step_usage" ||
      (push.event.type === "acp_extension" && push.event.ephemeral === true);
    if (!isEphemeral && push.seq > 0) {
      const dedupKey = `${push.runId}:${push.seq}:${push.event.type}`;
      if (this.ingestedDurableEventKeys.has(dedupKey)) {
        return;
      }
      this.ingestedDurableEventKeys.add(dedupKey);
      while (this.ingestedDurableEventKeys.size > 4096) {
        const oldest = this.ingestedDurableEventKeys.values().next().value;
        if (oldest === undefined) break;
        this.ingestedDurableEventKeys.delete(oldest);
      }
    }

    const ephem = this.opts.ephemeralRunResolvers.get(push.runId);
    if (ephem) {
      if (push.event.type === "done") {
        clearTimeout(ephem.timer);
        this.opts.ephemeralRunResolvers.delete(push.runId);
        ephem.resolve(push.event.finalText);
      } else if (push.event.type === "error") {
        clearTimeout(ephem.timer);
        this.opts.ephemeralRunResolvers.delete(push.runId);
        ephem.reject(new Error(push.event.message));
      }
      return;
    }

    const effectiveWorktreePath = worktreePath ?? push.worktreePath;
    const durableNodeSeq = !isEphemeral && push.seq > 0 ? push.seq : undefined;
    if (this.opts.callbacks.handleIncomingTurnEvent) {
      this.opts.callbacks.handleIncomingTurnEvent({
        sessionId: push.sessionId,
        runId: push.runId,
        generation: push.generation,
        event: push.event,
        worktreePath: effectiveWorktreePath,
        ...(durableNodeSeq !== undefined ? { nodeSeq: durableNodeSeq } : {}),
      });
    } else {
      const enrichedEvent = this.opts.callbacks.enrichIncomingTurnEvent(
        push.sessionId,
        push.event,
      );
      this.opts.orchestrator.ingestTurnEvent({
        sessionId: push.sessionId,
        runId: push.runId,
        generation: push.generation,
        event: enrichedEvent,
        worktreePath: effectiveWorktreePath,
        ...(durableNodeSeq !== undefined ? { nodeSeq: durableNodeSeq } : {}),
      });
    }
  }

  public handleNodeSocket(
    ws: WebSocket,
    upgradeAuthHeader?: string,
    transportInfo: NodeTransportSecurityInfo = { isSecureTransport: false },
  ): void {
    const nonce = createChallengeNonce();
    let authedNodeId: string | null = null;
    let currentConn: ConnectedNode | null = null;
    const upgradeBearer = extractBearerToken(upgradeAuthHeader);

    const authTimer = setTimeout(() => {
      if (!authedNodeId) {
        try {
          ws.close(4008, "Auth handshake timeout");
        } catch {
          // ignore
        }
      }
    }, NODE_WS_AUTH_HANDSHAKE_TIMEOUT_MS);
    authTimer.unref?.();

    try {
      ws.send(
        JSON.stringify({
          jsonrpc: "2.0",
          priority: "control",
          method: "node.challenge",
          params: { nonce },
        }),
      );
    } catch {
      clearTimeout(authTimer);
      try {
        ws.terminate();
      } catch {
        // ignore
      }
      return;
    }

    ws.on("pong", () => {
      if (!authedNodeId || !currentConn || currentConn.ws !== ws) return;
      const now = Date.now();
      currentConn.missedPongs = 0;
      currentConn.lastSeenAt = now;
      if (!currentConn.draining && this.nodes.get(authedNodeId) === currentConn) {
        this.opts.orchestrator.touchNodeHeartbeat(authedNodeId, now);
      }
    });

    ws.on("error", () => {
      // Close event cleans up node registration and pending RPCs
    });

    ws.on("message", (raw) => {
      if (currentConn && currentConn.ws === ws) {
        currentConn.lastSeenAt = Date.now();
        currentConn.missedPongs = 0;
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

        const existingNode = this.opts.orchestrator.getNode(reg.data.nodeId);
        const knownPubKey = this.opts.trustedKeys.get(reg.data.nodeId) ?? existingNode?.publicKey;
        let expectedPubKey = knownPubKey;

        if (!knownPubKey) {
          if (!this.opts.allowAutoEnroll) {
            ws.close(4003, "Node auto-enrollment is disabled");
            return;
          }
          if (this.opts.requireNodeEnrollToken) {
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
        clearTimeout(authTimer);
        const now = Date.now();
        const isDrainingRegister = reg.data.handoverRole === "draining";

        if (isDrainingRegister) {
          if (!existingNode) {
            this.opts.orchestrator.upsertNode({
              id: reg.data.nodeId,
              name: reg.data.name,
              platform: reg.data.platform,
              arch: reg.data.arch,
              publicKey: expectedPubKey,
              capabilities: reg.data.capabilities,
              allowedRoots: reg.data.allowedRoots,
              readOnlyRoots: reg.data.readOnlyRoots,
              status: this.nodes.has(authedNodeId) ? "online" : "offline",
              ...(reg.data.memoryTotalMb !== undefined
                ? { memoryTotalMb: reg.data.memoryTotalMb }
                : {}),
              ...(reg.data.agentVersion ? { agentVersion: reg.data.agentVersion } : {}),
            });
          }

          const drainingConn: ConnectedNode = {
            nodeId: authedNodeId,
            connectionGen: ++this.nextConnectionGen,
            ws,
            ...(transportInfo.remoteAddress ? { remoteAddress: transportInfo.remoteAddress } : {}),
            isSecureTransport: transportInfo.isSecureTransport,
            isPrivateLanTransport: Boolean(transportInfo.isPrivateLanTransport),
            warnedPlaintextLanCua: false,
            draining: true,
            activeRuns: new Map(),
            controlQueue: [],
            normalQueue: [],
            streamQueue: [],
            flushing: false,
            drainTimer: null,
            missedPongs: 0,
            lastSeenAt: now,
            lastPingSentAt: now,
          };
          currentConn = drainingConn;
          this.addDrainingConn(authedNodeId, drainingConn);
          for (const run of reg.data.activeRuns) {
            this.trackConnActiveRun(drainingConn, run, now);
          }

          if (reg.data.bufferedEvents.length > 0) {
            for (const buffered of reg.data.bufferedEvents) {
              if (buffered.event.type === "done" || buffered.event.type === "error") {
                this.untrackConnActiveRun(drainingConn, buffered.runId);
              }
              this.dispatchIncomingSessionEvent(buffered, buffered.worktreePath);
            }
          }

          // Reconcile reported runs safely WITHOUT retiring runs belonging to `primary`
          // (or another draining connection) that are absent from this draining connection's list.
          const reconcile = this.opts.orchestrator.reconcileNodeRuns(
            reg.data.nodeId,
            reg.data.activeRuns,
            {
              retireMissingRuns: false,
              markNodeOnline: this.nodes.has(authedNodeId),
              ...(this.opts.callbacks.getLivePartialTextForReconcile
                ? { getPartialText: this.opts.callbacks.getLivePartialTextForReconcile }
                : {}),
            },
          );

          if (reg.data.pendingApprovals.length > 0) {
            const reattachedSet = new Set(reconcile.reattachedRunIds);
            const deadRunSet = new Set<string>([
              ...reconcile.retiredRunIds,
              ...reconcile.staleRunsToCancel.map((s) => s.runId),
            ]);
            for (const pendingApproval of reg.data.pendingApprovals) {
              if (
                !reattachedSet.has(pendingApproval.runId) ||
                deadRunSet.has(pendingApproval.runId)
              ) {
                continue;
              }
              this.approvalOwnerConn.set(pendingApproval.approvalId, {
                conn: drainingConn,
                runId: pendingApproval.runId,
              });
              this.opts.orchestrator.recordApprovalRequest(
                this.opts.callbacks.sanitizeApprovalRequestForPersistence(pendingApproval),
              );
            }
          }

          if (frame.id !== undefined) {
            ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true, reconcile } }));
          }

          for (const stale of reconcile.staleRunsToCancel) {
            this.untrackConnActiveRun(drainingConn, stale.runId);
            void this.callConnRpc(
              drainingConn,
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

          this.opts.orchestrator.reviveRecentDeadControlEffects(
            authedNodeId,
            DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
            now,
          );
          this.opts.coreDb.db
            .prepare(
              `UPDATE outbox_effects SET next_retry_at = 0, updated_at = ?
               WHERE target = ? AND lane = 'control' AND status = 'pending'`,
            )
            .run(now, authedNodeId);
          void this.opts.outbox.drainLane("control");
          return;
        }

        const registeredNode = this.opts.orchestrator.upsertNode({
          id: reg.data.nodeId,
          name: reg.data.name,
          platform: reg.data.platform,
          arch: reg.data.arch,
          publicKey: expectedPubKey,
          capabilities: reg.data.capabilities,
          allowedRoots: reg.data.allowedRoots,
          readOnlyRoots: reg.data.readOnlyRoots,
          status: "online",
          ...(reg.data.memoryTotalMb !== undefined
            ? { memoryTotalMb: reg.data.memoryTotalMb }
            : {}),
          ...(reg.data.agentVersion ? { agentVersion: reg.data.agentVersion } : {}),
        });

        const prevConn = this.nodes.get(authedNodeId);
        if (prevConn && prevConn.ws !== ws) {
          const shouldDemotePrev =
            reg.data.handoverTakeover === true || prevConn.draining === true;
          if (shouldDemotePrev) {
            prevConn.draining = true;
            this.addDrainingConn(authedNodeId, prevConn);
            // Fire non-blocking drain RPC so the demoted generation stops accepting new turns,
            // frees idle warm slots, and exits cleanly once its active runs finish.
            void this.callConnRpc(
              prevConn,
              "node.enter_drain_handover",
              { reason: "handover_takeover" },
              { priority: "control", timeoutMs: 10_000 },
            ).catch(() => undefined);
          } else {
            if (prevConn.drainTimer) {
              clearTimeout(prevConn.drainTimer);
              prevConn.drainTimer = null;
            }
            this.releaseConnOwnership(prevConn);
            prevConn.ws.close(4000, "Superseded by newer node connection");
          }
        }
        if (reg.data.approvalRules) {
          this.nodeApprovalRules.set(authedNodeId, reg.data.approvalRules);
        } else {
          this.nodeApprovalRules.delete(authedNodeId);
        }
        const primaryConn: ConnectedNode = {
          nodeId: authedNodeId,
          connectionGen: ++this.nextConnectionGen,
          ws,
          ...(transportInfo.remoteAddress ? { remoteAddress: transportInfo.remoteAddress } : {}),
          isSecureTransport: transportInfo.isSecureTransport,
          isPrivateLanTransport: Boolean(transportInfo.isPrivateLanTransport),
          warnedPlaintextLanCua: false,
          draining: false,
          activeRuns: new Map(),
          controlQueue: [],
          normalQueue: [],
          streamQueue: [],
          flushing: false,
          drainTimer: null,
          missedPongs: 0,
          lastSeenAt: now,
          lastPingSentAt: now,
        };
        currentConn = primaryConn;
        this.nodes.set(authedNodeId, primaryConn);
        for (const run of reg.data.activeRuns) {
          this.trackConnActiveRun(primaryConn, run, now);
        }
        this.opts.callbacks.onNodeConnected?.(authedNodeId);

        // Replay any buffered durable session events emitted while WS was offline BEFORE
        // `reconcileNodeRuns()` runs, so completed turns transition cleanly to `succeeded`/`idle`
        // instead of being falsely retired to `interrupted_unknown`.
        if (reg.data.bufferedEvents.length > 0) {
          for (const buffered of reg.data.bufferedEvents) {
            if (buffered.event.type === "done" || buffered.event.type === "error") {
              this.untrackConnActiveRun(primaryConn, buffered.runId);
            }
            this.dispatchIncomingSessionEvent(buffered, buffered.worktreePath);
          }
        }

        // Union active runs across `primary` AND all live `drainingNodes` so Hub never falsely
        // retires an in-flight run still safely executing on a draining old-generation NodeAgent.
        const unifiedActiveRuns = this.collectUnifiedActiveRuns(authedNodeId);
        const reconcile = this.opts.orchestrator.reconcileNodeRuns(
          reg.data.nodeId,
          unifiedActiveRuns,
          this.opts.callbacks.getLivePartialTextForReconcile
            ? { getPartialText: this.opts.callbacks.getLivePartialTextForReconcile }
            : undefined,
        );

        // Reconcile any unresolved L2 approval requests still blocking active runs on this node.
        // Strictly skip runs retired/cancelled by reconcile; recordApprovalRequest deduplicates by approvalId.
        if (reg.data.pendingApprovals.length > 0) {
          const reattachedSet = new Set(reconcile.reattachedRunIds);
          const deadRunSet = new Set<string>([
            ...reconcile.retiredRunIds,
            ...reconcile.staleRunsToCancel.map((s) => s.runId),
          ]);
          for (const pendingApproval of reg.data.pendingApprovals) {
            if (
              !reattachedSet.has(pendingApproval.runId) ||
              deadRunSet.has(pendingApproval.runId)
            ) {
              continue;
            }
            this.approvalOwnerConn.set(pendingApproval.approvalId, {
              conn: primaryConn,
              runId: pendingApproval.runId,
            });
            this.opts.orchestrator.recordApprovalRequest(
              this.opts.callbacks.sanitizeApprovalRequestForPersistence(pendingApproval),
            );
          }
        }

        if (frame.id !== undefined) {
          ws.send(JSON.stringify({ jsonrpc: "2.0", id: frame.id, result: { ok: true, reconcile } }));
        }

        // [PR-C-6] Broadcast live node online status & telemetry to UI clients
        this.opts.callbacks.broadcastNodeStatus(authedNodeId, "online", {
          lastHeartbeat: registeredNode.lastHeartbeat,
          cpuLoadPct: registeredNode.cpuLoadPct ?? null,
          memoryUsedMb: registeredNode.memoryUsedMb ?? null,
          memoryTotalMb: registeredNode.memoryTotalMb ?? null,
          readOnlyRoots: registeredNode.readOnlyRoots ?? [],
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
        this.opts.callbacks.reconcileNodeBrowserLeases(authedNodeId, reg.data.activeBrowserLeases);

        // [PR-A-P2] Revive recently dead-lettered control-lane effects (<=315s, covering NodeAgent 310s approval timeout)
        this.opts.orchestrator.reviveRecentDeadControlEffects(
          authedNodeId,
          DEFAULT_CONTROL_REVIVAL_WINDOW_MS,
          now,
        );

        // Immediately release backoff on queued control-lane & turn-lane outbox effects for this node
        this.opts.coreDb.db
          .prepare(
            `UPDATE outbox_effects SET next_retry_at = 0, updated_at = ?
             WHERE target = ? AND lane IN ('control', 'turn') AND status = 'pending'`,
          )
          .run(now, authedNodeId);
        void this.opts.outbox.drainLane("control");
        void this.opts.outbox.drainLane("turn");

        // [BE-P1-1] Wake any parent delegation batches awaiting children retired to interrupted_unknown
        this.opts.callbacks.wakeAffectedBatchParents(reconcile.affectedBatchParents);

        // [Wave 3.5] Recover any unconsumed prompt_followup user_steers after reconcile once node is online
        this.opts.callbacks.onNodeReconciledRuns?.(authedNodeId, reconcile.retiredRuns);
        return;
      }

      // 3. Authenticated Node notifications
      const isDrainingConn = Boolean(currentConn?.draining);
      switch (frame.method) {
        case "node.heartbeat": {
          const hb = NodeHeartbeatParamsSchema.safeParse(frame.params);
          if (hb.success) {
            const now = Date.now();
            if (currentConn) {
              const reportedRunIds = new Set<string>();
              for (const run of hb.data.activeRuns) {
                reportedRunIds.add(run.runId);
                this.trackConnActiveRun(currentConn, run, now);
              }
              for (const [runId, tracked] of [...currentConn.activeRuns.entries()]) {
                if (!reportedRunIds.has(runId) && now - tracked.trackedAt > 2_000) {
                  this.untrackConnActiveRun(currentConn, runId);
                }
              }
            }
            // Ignore heartbeat telemetry overwrites from draining connections
            if (isDrainingConn) break;
            // Always record Hub-side monotonic wall clock so cross-machine clock skew never expires healthy nodes
            this.opts.orchestrator.touchNodeHeartbeat(authedNodeId, now, {
              ...(hb.data.cpuLoadPct !== undefined ? { cpuLoadPct: hb.data.cpuLoadPct } : {}),
              ...(hb.data.memoryUsedMb !== undefined ? { memoryUsedMb: hb.data.memoryUsedMb } : {}),
              ...(hb.data.memoryTotalMb !== undefined
                ? { memoryTotalMb: hb.data.memoryTotalMb }
                : {}),
              ...(hb.data.agentVersion !== undefined ? { agentVersion: hb.data.agentVersion } : {}),
              ...(hb.data.acpWarmPool !== undefined ? { acpWarmPool: hb.data.acpWarmPool } : {}),
            });
            const updatedNode = this.opts.orchestrator.getNode(authedNodeId);
            this.opts.callbacks.broadcastNodeStatus(authedNodeId, "online", {
              lastHeartbeat: updatedNode?.lastHeartbeat ?? now,
              cpuLoadPct: updatedNode?.cpuLoadPct ?? null,
              memoryUsedMb: updatedNode?.memoryUsedMb ?? null,
              memoryTotalMb: updatedNode?.memoryTotalMb ?? null,
              agentVersion: updatedNode?.agentVersion ?? null,
              ...(updatedNode?.acpWarmPool ? { acpWarmPool: updatedNode.acpWarmPool } : {}),
            });
          }
          break;
        }
        case "node.capabilities_update": {
          // Ignore capability overwrites from draining connections
          if (isDrainingConn) break;
          const parsed = NodeCapabilitiesUpdateParamsSchema.safeParse(frame.params);
          if (parsed.success) {
            this.opts.callbacks.applyNodeCapabilitiesUpdate(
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
            if (currentConn) {
              if (push.data.event.type === "done" || push.data.event.type === "error") {
                this.untrackConnActiveRun(currentConn, push.data.runId);
              } else {
                this.trackConnActiveRun(currentConn, {
                  runId: push.data.runId,
                  sessionId: push.data.sessionId,
                  generation: push.data.generation,
                  lastEventSeq: push.data.seq,
                });
              }
            }
            const worktreePath =
              push.data.worktreePath ??
              (frame.params as { worktreePath?: string } | undefined)?.worktreePath;
            this.dispatchIncomingSessionEvent(push.data, worktreePath);
          }
          break;
        }
        case "session.native_meta": {
          const parsed = SessionNativeMetaPushSchema.safeParse(frame.params);
          if (parsed.success) {
            this.opts.callbacks.onSessionNativeMeta?.(authedNodeId, parsed.data);
          }
          break;
        }
        case "policy.approval_request": {
          const req = ApprovalRequestSchema.safeParse(frame.params);
          if (req.success) {
            if (currentConn) {
              this.trackConnActiveRun(currentConn, {
                runId: req.data.runId,
                sessionId: req.data.sessionId,
                generation: req.data.generation,
                lastEventSeq: 0,
              });
              this.approvalOwnerConn.set(req.data.approvalId, {
                conn: currentConn,
                runId: req.data.runId,
              });
            }
            this.opts.orchestrator.recordApprovalRequest(
              this.opts.callbacks.sanitizeApprovalRequestForPersistence(req.data),
            );
          }
          break;
        }
        case "browser.stream_frame": {
          const parsedFrame = unwrapStreamFramePayload(frame.params);
          if (parsedFrame) {
            this.opts.callbacks.onBrowserStreamFrame(authedNodeId, parsedFrame);
          }
          break;
        }
        case "browser.stream_event": {
          const parsed = BrowserStreamEventRpcSchema.safeParse(frame.params);
          if (parsed.success) {
            this.opts.callbacks.onBrowserStreamEvent(authedNodeId, parsed.data);
          }
          break;
        }
        case "browser.stream_closed": {
          const p = frame.params as
            | { profileId?: string; viewerId?: string; reason?: string }
            | undefined;
          if (p?.profileId) {
            this.opts.callbacks.onBrowserStreamClosed(authedNodeId, {
              profileId: p.profileId,
              ...(p.viewerId ? { viewerId: p.viewerId } : {}),
              ...(p.reason ? { reason: p.reason } : {}),
            });
          }
          break;
        }
        case "mobile.stream_frame": {
          const parsed = MobileCuaStreamFrameEventSchema.safeParse(frame.params);
          if (parsed.success) {
            this.opts.callbacks.onMobileStreamFrame?.(authedNodeId, parsed.data);
          }
          break;
        }
        case "mobile.stream_closed": {
          const parsed = MobileCuaStreamClosedEventSchema.safeParse(frame.params);
          if (parsed.success) {
            this.opts.callbacks.onMobileStreamClosed?.(authedNodeId, parsed.data);
          }
          break;
        }
        case "pty.output": {
          const p = frame.params as { name?: string; data?: string } | undefined;
          if (p?.name && typeof p.data === "string") {
            this.opts.callbacks.onPtyOutput(authedNodeId, p.name, p.data);
          }
          break;
        }
        case "pty.exit": {
          const p = frame.params as { name?: string; exitCode?: number | null } | undefined;
          if (p?.name) {
            this.opts.callbacks.onPtyExit(authedNodeId, p.name, p.exitCode ?? null);
          }
          break;
        }
        case "pty.status_snapshot": {
          if (isDrainingConn) break;
          const parsed = PtyStatusSnapshotParamsSchema.safeParse(frame.params);
          if (parsed.success) {
            const now = Date.now();
            const result = this.opts.orchestrator.reconcileTerminalStatusSnapshot(
              authedNodeId,
              parsed.data.terminals,
              now,
              { delta: parsed.data.delta },
            );
            if (result.changed) {
              const node = this.opts.orchestrator.getNode(authedNodeId);
              const nodeName = node?.name ?? authedNodeId;
              const enrich = (item: (typeof result.openItems)[number]) => ({
                ...item,
                nodeName,
              });
              this.opts.orchestrator.eventBus.emitDurable({
                seq: 0,
                eventId: `ta_${randomUUID().slice(0, 12)}`,
                sessionId: "",
                turnIndex: 0,
                generation: 0,
                kind: "terminal_attention_updated",
                payload: {
                  nodeId: authedNodeId,
                  nodeName,
                  opened: result.opened.map(enrich),
                  updated: result.updated.map(enrich),
                  resolved: result.resolved.map(enrich),
                  openCount: result.openItems.length,
                },
                createdAt: now,
              });
            }
          }
          break;
        }
        default:
          break;
      }
    });

    ws.on("close", () => {
      clearTimeout(authTimer);
      if (!authedNodeId || !currentConn || currentConn.ws !== ws) return;
      if (currentConn.drainTimer) {
        clearTimeout(currentConn.drainTimer);
        currentConn.drainTimer = null;
      }
      this.releaseConnOwnership(currentConn);
      this.rejectPendingRpcsForConn(currentConn, `Node ${authedNodeId} disconnected`);

      if (this.nodes.get(authedNodeId) === currentConn) {
        this.nodes.delete(authedNodeId);
        this.opts.orchestrator.markNodeOffline(authedNodeId);
        this.opts.callbacks.broadcastNodeStatus(authedNodeId, "offline");
        this.opts.callbacks.closeBrowserViewersForNode(authedNodeId, "node_disconnected");
        this.opts.callbacks.closeMobileViewersForNode?.(authedNodeId, "node_disconnected");
        this.opts.callbacks.onNodeDisconnected?.(authedNodeId, "node_disconnected");
      } else {
        // Draining connection closed: remove from drainingNodes and NEVER mark node offline while primary remains connected!
        this.removeDrainingConn(authedNodeId, currentConn);
      }
    });
  }

  private rejectPendingRpcsForConn(conn: ConnectedNode, reason: string): void {
    for (const [rpcId, pending] of [...this.pendingRpcs.entries()]) {
      if (pending.conn !== conn) continue;
      this.pendingRpcs.delete(rpcId);
      clearTimeout(pending.timer);
      pending.reject(new Error(reason));
    }
  }

  private evictDeadDrainingConn(nodeId: string, conn: ConnectedNode, reason: string): void {
    if (conn.drainTimer) {
      clearTimeout(conn.drainTimer);
      conn.drainTimer = null;
    }
    this.removeDrainingConn(nodeId, conn);
    this.releaseConnOwnership(conn);
    this.rejectPendingRpcsForConn(conn, reason);
    try {
      conn.ws.terminate();
    } catch {
      // Ignore socket termination errors
    }
  }

  private evictDeadNode(nodeId: string, conn: ConnectedNode, reason: string): void {
    if (conn.drainTimer) {
      clearTimeout(conn.drainTimer);
      conn.drainTimer = null;
    }
    this.releaseConnOwnership(conn);
    this.rejectPendingRpcsForConn(conn, reason);
    if (this.nodes.get(nodeId) === conn) {
      this.nodes.delete(nodeId);
      this.opts.orchestrator.markNodeOffline(nodeId);
      this.opts.callbacks.broadcastNodeStatus(nodeId, "offline");
      this.opts.callbacks.closeBrowserViewersForNode(nodeId, "node_disconnected");
      this.opts.callbacks.closeMobileViewersForNode?.(nodeId, "node_disconnected");
      this.opts.callbacks.onNodeDisconnected?.(nodeId, reason);
    } else {
      this.removeDrainingConn(nodeId, conn);
    }
    try {
      conn.ws.terminate();
    } catch {
      // Ignore socket termination errors
    }
  }

  private enqueueFrame(conn: ConnectedNode, priority: WirePriority, payload: string): void {
    if (priority === "control") {
      conn.controlQueue.push(payload);
    } else if (priority === "stream") {
      while (conn.streamQueue.length >= 64) {
        conn.streamQueue.shift(); // bounded backpressure: drop oldest stream frame, never starve control!
      }
      conn.streamQueue.push(payload);
    } else {
      conn.normalQueue.push(payload);
    }
    this.flushNodeQueue(conn);
  }

  private scheduleNodeDrain(conn: ConnectedNode): void {
    if (conn.drainTimer || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.drainTimer = setTimeout(() => {
      conn.drainTimer = null;
      this.flushNodeQueue(conn);
    }, NODE_WS_DRAIN_POLL_MS);
    conn.drainTimer.unref?.();
  }

  private flushNodeQueue(conn: ConnectedNode): void {
    if (conn.flushing || conn.ws.readyState !== conn.ws.OPEN) return;
    conn.flushing = true;
    try {
      while (conn.ws.readyState === conn.ws.OPEN) {
        // Control frames ALWAYS bypass backpressure and flush immediately
        const controlNext = conn.controlQueue.shift();
        if (controlNext !== undefined) {
          try {
            conn.ws.send(controlNext);
          } catch {
            this.evictDeadNode(conn.nodeId, conn, `Node ${conn.nodeId} send failed`);
            break;
          }
          continue;
        }
        if (conn.normalQueue.length === 0 && conn.streamQueue.length === 0) {
          break;
        }
        if (conn.ws.bufferedAmount > NODE_WS_STREAM_BACKPRESSURE_BYTES) {
          this.scheduleNodeDrain(conn);
          break;
        }
        const next = conn.normalQueue.shift() ?? conn.streamQueue.shift();
        if (next === undefined) break;
        try {
          conn.ws.send(next);
        } catch {
          this.evictDeadNode(conn.nodeId, conn, `Node ${conn.nodeId} send failed`);
          break;
        }
      }
    } finally {
      conn.flushing = false;
    }
  }
}
