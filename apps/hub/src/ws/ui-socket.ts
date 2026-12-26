import type { WebSocket } from "ws";

export const UI_WS_PING_INTERVAL_MS = 30_000;
export const UI_WS_MAX_BUFFERED_BYTES = 1_048_576;

/**
 * Manages `/ws/ui` real-time client sockets, heartbeat ping/pong eviction,
 * and backpressure-aware broadcasts (dropping ephemeral deltas above 1 MiB
 * while always preserving durable events).
 */
export class UiSocketHub {
  public readonly clients = new Set<WebSocket>();
  private readonly clientAlive = new WeakMap<WebSocket, boolean>();
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly uiPingIntervalMs = UI_WS_PING_INTERVAL_MS) {}

  public handleUiSocket(ws: WebSocket, connectedNodeIds: string[]): void {
    this.clients.add(ws);
    this.clientAlive.set(ws, true);
    ws.on("pong", () => {
      this.clientAlive.set(ws, true);
    });
    ws.on("message", (raw) => {
      this.clientAlive.set(ws, true);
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
          connectedNodes: connectedNodeIds,
          supportsPing: true,
          timestamp: Date.now(),
        },
      }),
    );
    ws.on("close", () => {
      this.clients.delete(ws);
    });
    ws.on("error", () => {
      this.clients.delete(ws);
    });
  }

  public broadcastUi(payload: { scope: string; event: unknown }): void {
    if (this.clients.size === 0) return;
    const isEphemeral = payload.scope === "ephemeral";
    const raw = JSON.stringify(payload);
    for (const ws of this.clients) {
      if (ws.readyState !== ws.OPEN) continue;
      if (isEphemeral && ws.bufferedAmount > UI_WS_MAX_BUFFERED_BYTES) {
        // Drop high-frequency ephemeral delta frames under socket backpressure; preserve durable events
        continue;
      }
      ws.send(raw);
    }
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
  }
}
