import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import { UiWsSubscribeMessageSchema, type UiWsEphemeralMode } from "@nous/protocol";

export const UI_WS_PING_INTERVAL_MS = 30_000;
export const UI_WS_MAX_BUFFERED_BYTES = 1_048_576;
export const UI_WS_MAX_STALLED_BUFFERED_BYTES = 16 * 1024 * 1024; // 16 MiB
export const VIRTUAL_UI_WS_MAX_BUFFERED_BYTES = 512 * 1024; // 512 KiB
export const VIRTUAL_UI_WS_IDLE_TIMEOUT_MS = 5 * 60_000;

export interface UiClientTransport {
  readonly id: string;
  readonly deviceId?: string;
  readonly peerId?: string;
  isOpen(): boolean;
  bufferedAmount(): number;
  send(raw: string): void;
  close(code?: number, reason?: string): void;
}

interface UiClientSubscriptionState {
  deviceId?: string;
  peerId?: string;
  ephemeralMode: UiWsEphemeralMode;
  activeSessionId: string | null;
}

export interface UiSocketHubOptions {
  uiPingIntervalMs?: number;
  virtualClientIdleTimeoutMs?: number;
  getLatestSyncSeq?: () => number;
}

function extractEventSessionId(event: unknown): string | null {
  if (!event || typeof event !== "object") return null;
  const sid = (event as { sessionId?: unknown }).sessionId;
  return typeof sid === "string" && sid.trim().length > 0 ? sid.trim() : null;
}

/**
 * Manages `/ws/ui` real-time client sockets (both direct WebSockets and virtual E2EE relay channels),
 * heartbeat ping/pong eviction, selective ephemeral subscription filtering, per-device revocation close,
 * and backpressure-aware broadcasts (dropping ephemeral deltas above 1 MiB while preserving durable events).
 */
export class UiSocketHub {
  public readonly clients = new Set<WebSocket>();
  private readonly clientAlive = new WeakMap<WebSocket, boolean>();
  private readonly wsState = new WeakMap<WebSocket, UiClientSubscriptionState>();
  private readonly virtualClients = new Map<
    string,
    { transport: UiClientTransport; state: UiClientSubscriptionState; lastSeenAt: number }
  >();
  private readonly uiPingIntervalMs: number;
  private readonly virtualClientIdleTimeoutMs: number;
  private readonly getLatestSyncSeq?: () => number;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(optsOrPingMs: number | UiSocketHubOptions = UI_WS_PING_INTERVAL_MS) {
    if (typeof optsOrPingMs === "number") {
      this.uiPingIntervalMs = optsOrPingMs;
      this.virtualClientIdleTimeoutMs = VIRTUAL_UI_WS_IDLE_TIMEOUT_MS;
    } else {
      this.uiPingIntervalMs = optsOrPingMs.uiPingIntervalMs ?? UI_WS_PING_INTERVAL_MS;
      this.virtualClientIdleTimeoutMs =
        optsOrPingMs.virtualClientIdleTimeoutMs ?? VIRTUAL_UI_WS_IDLE_TIMEOUT_MS;
      this.getLatestSyncSeq = optsOrPingMs.getLatestSyncSeq;
    }
  }

  public get virtualClientCount(): number {
    return this.virtualClients.size;
  }

  public handleUiSocket(
    ws: WebSocket,
    connectedNodeIds: string[],
    opts?: { deviceId?: string },
  ): void {
    const state: UiClientSubscriptionState = {
      ...(opts?.deviceId ? { deviceId: opts.deviceId } : {}),
      ephemeralMode: "all",
      activeSessionId: null,
    };
    this.clients.add(ws);
    this.clientAlive.set(ws, true);
    this.wsState.set(ws, state);

    ws.on("pong", () => {
      this.clientAlive.set(ws, true);
    });
    ws.on("message", (raw) => {
      this.clientAlive.set(ws, true);
      this.handleControlFrame(
        raw.toString("utf-8"),
        state,
        (reply) => {
          if (ws.readyState === ws.OPEN) {
            try {
              ws.send(reply);
            } catch {
              this.clients.delete(ws);
            }
          }
        },
      );
    });

    const latestSyncSeq = this.getLatestSyncSeq?.();
    try {
      ws.send(
        JSON.stringify({
          scope: "system",
          event: {
            type: "hello",
            connectedNodes: connectedNodeIds,
            supportsPing: true,
            supportsSubscribe: true,
            ...(latestSyncSeq !== undefined ? { latestSyncSeq } : {}),
            timestamp: Date.now(),
          },
        }),
      );
    } catch {
      this.clients.delete(ws);
    }
    ws.on("close", () => {
      this.clients.delete(ws);
    });
    ws.on("error", () => {
      this.clients.delete(ws);
    });
  }

  /**
   * Attaches a virtual `/ws/ui` client bridged over an E2EE Relay tunnel, sharing identical
   * `hello`, `ping`/`pong`, `subscribe` filtering, backpressure protection, and revocation close semantics.
   */
  public attachVirtualClient(
    transport: UiClientTransport,
    connectedNodeIds: string[],
  ): {
    id: string;
    handleInboundText: (raw: string) => void;
    detach: () => void;
  } {
    const id = transport.id || `vui_${randomUUID().slice(0, 10)}`;
    const state: UiClientSubscriptionState = {
      ...(transport.deviceId ? { deviceId: transport.deviceId } : {}),
      ...(transport.peerId ? { peerId: transport.peerId } : {}),
      ephemeralMode: "all",
      activeSessionId: null,
    };
    const entry = { transport, state, lastSeenAt: Date.now() };
    this.virtualClients.set(id, entry);

    const latestSyncSeq = this.getLatestSyncSeq?.();
    if (transport.isOpen()) {
      transport.send(
        JSON.stringify({
          scope: "system",
          event: {
            type: "hello",
            connectedNodes: connectedNodeIds,
            supportsPing: true,
            supportsSubscribe: true,
            ...(latestSyncSeq !== undefined ? { latestSyncSeq } : {}),
            timestamp: Date.now(),
          },
        }),
      );
    }

    return {
      id,
      handleInboundText: (raw: string) => {
        entry.lastSeenAt = Date.now();
        this.handleControlFrame(raw, state, (reply) => {
          if (transport.isOpen()) {
            transport.send(reply);
          }
        });
      },
      detach: () => {
        this.virtualClients.delete(id);
      },
    };
  }

  private handleControlFrame(
    rawText: string,
    state: UiClientSubscriptionState,
    sendReply: (serialized: string) => void,
  ): void {
    try {
      const msg = JSON.parse(rawText) as { type?: unknown };
      if (msg.type === "ping") {
        sendReply(JSON.stringify({ type: "pong" }));
        return;
      }
      if (msg.type === "subscribe") {
        const parsed = UiWsSubscribeMessageSchema.safeParse(msg);
        if (!parsed.success) return;
        if (parsed.data.ephemeralMode !== undefined) {
          state.ephemeralMode = parsed.data.ephemeralMode;
        }
        if (parsed.data.activeSessionId !== undefined) {
          state.activeSessionId = parsed.data.activeSessionId;
        }
        sendReply(
          JSON.stringify({
            scope: "system",
            event: {
              type: "subscribed",
              activeSessionId: state.activeSessionId,
              ephemeralMode: state.ephemeralMode,
              timestamp: Date.now(),
            },
          }),
        );
      }
    } catch {
      // Ignore malformed or non-JSON client frames on /ws/ui
    }
  }

  private shouldDeliverToClient(
    isEphemeral: boolean,
    eventSessionId: string | null,
    state: UiClientSubscriptionState | undefined,
  ): boolean {
    if (!isEphemeral || !state || state.ephemeralMode === "all") {
      return true;
    }
    if (state.ephemeralMode === "none") {
      return false;
    }
    // ephemeralMode === "active_only"
    return Boolean(state.activeSessionId && eventSessionId && state.activeSessionId === eventSessionId);
  }

  public broadcastUi(payload: { scope: string; event: unknown; syncSeq?: number }): void {
    if (this.clients.size === 0 && this.virtualClients.size === 0) return;
    const isEphemeral = payload.scope === "ephemeral";
    const eventSessionId = isEphemeral ? extractEventSessionId(payload.event) : null;

    let wirePayload = payload;
    if (payload.scope === "durable" && payload.syncSeq === undefined && this.getLatestSyncSeq) {
      const syncSeq = this.getLatestSyncSeq();
      if (syncSeq > 0) {
        wirePayload = { ...payload, syncSeq };
      }
    }

    const raw = JSON.stringify(wirePayload);
    for (const ws of [...this.clients]) {
      if (ws.readyState !== ws.OPEN) continue;
      if (ws.bufferedAmount > UI_WS_MAX_STALLED_BUFFERED_BYTES) {
        // Evict stalled clients accumulating >16 MiB of unread frames to prevent Hub OOM
        this.clients.delete(ws);
        try {
          ws.close(1008, "backpressure_timeout");
        } catch {
          // ignore
        }
        continue;
      }
      if (isEphemeral && ws.bufferedAmount > UI_WS_MAX_BUFFERED_BYTES) {
        // Drop high-frequency ephemeral delta frames under socket backpressure; preserve durable events
        continue;
      }
      if (!this.shouldDeliverToClient(isEphemeral, eventSessionId, this.wsState.get(ws))) {
        continue;
      }
      try {
        ws.send(raw);
      } catch {
        this.clients.delete(ws);
      }
    }

    for (const [id, entry] of [...this.virtualClients.entries()]) {
      if (!entry.transport.isOpen()) {
        this.virtualClients.delete(id);
        continue;
      }
      if (isEphemeral && entry.transport.bufferedAmount() > VIRTUAL_UI_WS_MAX_BUFFERED_BYTES) {
        continue;
      }
      if (!this.shouldDeliverToClient(isEphemeral, eventSessionId, entry.state)) {
        continue;
      }
      try {
        entry.transport.send(raw);
      } catch {
        this.virtualClients.delete(id);
      }
    }
  }

  /**
   * Immediately closes all direct `/ws/ui` and virtual relay UI clients bound to `deviceId`.
   */
  public disconnectDevice(deviceId: string, code = 4001, reason = "DEVICE_REVOKED"): number {
    let closed = 0;
    for (const ws of [...this.clients]) {
      const state = this.wsState.get(ws);
      if (state?.deviceId === deviceId) {
        this.clients.delete(ws);
        closed += 1;
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    }
    for (const [id, entry] of [...this.virtualClients.entries()]) {
      if (entry.state.deviceId === deviceId) {
        this.virtualClients.delete(id);
        closed += 1;
        try {
          entry.transport.close(code, reason);
        } catch {
          // ignore
        }
      }
    }
    return closed;
  }

  /**
   * Refreshes `lastSeenAt` for all active virtual `/ws/ui` clients belonging to `peerId`
   * when E2EE tunnel keepalive/ping frames arrive on that peer, preventing false `1001 IDLE_TIMEOUT`
   * disconnects during long-lived cellular relay sessions.
   */
  public touchPeerVirtualClients(peerId: string, now = Date.now()): number {
    let touched = 0;
    for (const entry of this.virtualClients.values()) {
      if (entry.state.peerId === peerId && entry.transport.isOpen()) {
        entry.lastSeenAt = now;
        touched += 1;
      }
    }
    return touched;
  }

  /**
   * Immediately closes all virtual relay UI clients bound to `peerId`.
   */
  public disconnectPeer(peerId: string, code = 4001, reason = "PEER_REVOKED"): number {
    let closed = 0;
    for (const [id, entry] of [...this.virtualClients.entries()]) {
      if (entry.state.peerId === peerId) {
        this.virtualClients.delete(id);
        closed += 1;
        try {
          entry.transport.close(code, reason);
        } catch {
          // ignore
        }
      }
    }
    return closed;
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer || this.uiPingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const ws of [...this.clients]) {
        if (ws.readyState !== ws.OPEN) {
          this.clients.delete(ws);
          continue;
        }
        if (this.clientAlive.get(ws) === false) {
          this.clients.delete(ws);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        this.clientAlive.set(ws, false);
        try {
          ws.ping();
        } catch {
          this.clients.delete(ws);
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }

      if (this.virtualClientIdleTimeoutMs > 0) {
        const now = Date.now();
        for (const [id, entry] of [...this.virtualClients.entries()]) {
          if (!entry.transport.isOpen()) {
            this.virtualClients.delete(id);
            continue;
          }
          if (now - entry.lastSeenAt > this.virtualClientIdleTimeoutMs) {
            this.virtualClients.delete(id);
            try {
              entry.transport.close(1001, "IDLE_TIMEOUT");
            } catch {
              // ignore
            }
          }
        }
      }
    }, this.uiPingIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  public stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  public closeAll(): void {
    this.stopHeartbeat();
    for (const ws of this.clients) {
      ws.close();
    }
    this.clients.clear();
    for (const entry of this.virtualClients.values()) {
      try {
        entry.transport.close(1001, "HUB_STOPPING");
      } catch {
        // ignore
      }
    }
    this.virtualClients.clear();
  }
}
