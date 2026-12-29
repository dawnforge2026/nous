import type { WebSocket } from "ws";
import type { NodeTransportBridge } from "./node-bridge.js";

export const PTY_WS_PING_INTERVAL_MS = 30_000;
export const PTY_WS_MAX_BUFFERED_BYTES = 4 * 1024 * 1024; // 4 MiB

/**
 * Bidirectional interactive PTY WebSocket proxy (`/ws/pty/:nodeId/:name`):
 * streams real terminal bytes (`output`/`exit`) and forwards keyboard input (`input`) & `resize` to the Node,
 * with per-device revocation close (`4001`), 30s ping/pong eviction, and 4 MiB bufferedAmount guard.
 */
export class PtyWsProxy {
  /** Key: `${nodeId}::${name}` -> set of interactive PTY WebSocket clients */
  private readonly ptyClients = new Map<string, Set<WebSocket>>();
  private readonly clientDeviceIds = new WeakMap<WebSocket, string>();
  private readonly clientAlive = new WeakMap<WebSocket, boolean>();
  private readonly pingIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly nodeBridge: NodeTransportBridge,
    opts?: { pingIntervalMs?: number },
  ) {
    this.pingIntervalMs = opts?.pingIntervalMs ?? PTY_WS_PING_INTERVAL_MS;
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer || this.pingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const set of [...this.ptyClients.values()]) {
        for (const ws of [...set]) {
          if (ws.readyState !== ws.OPEN) {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
            continue;
          }
          if (this.clientAlive.get(ws) === false) {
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
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }
        }
      }
    }, this.pingIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  public stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  public disconnectDevice(deviceId: string, code = 4001, reason = "DEVICE_REVOKED"): number {
    let closed = 0;
    for (const set of [...this.ptyClients.values()]) {
      for (const ws of [...set]) {
        if (this.clientDeviceIds.get(ws) !== deviceId) continue;
        closed += 1;
        try {
          ws.close(code, reason);
        } catch {
          // ignore
        }
      }
    }
    return closed;
  }

  public closeForNode(nodeId: string, reason = "node_disconnected"): number {
    const prefix = `${nodeId}::`;
    let closed = 0;
    for (const [key, set] of [...this.ptyClients.entries()]) {
      if (!key.startsWith(prefix)) continue;
      this.ptyClients.delete(key);
      for (const ws of [...set]) {
        closed += 1;
        try {
          if (ws.readyState === ws.OPEN) {
            ws.send(JSON.stringify({ type: "error", message: `Node ${nodeId} disconnected` }));
          }
          ws.close(1011, reason);
        } catch {
          // ignore
        }
      }
    }
    return closed;
  }

  public deliverOutput(nodeId: string, name: string, data: string): void {
    const key = `${nodeId}::${name}`;
    const clients = this.ptyClients.get(key);
    if (!clients || clients.size === 0) return;
    const payload = JSON.stringify({ type: "output", data });
    for (const clientWs of [...clients]) {
      if (
        clientWs.readyState === clientWs.OPEN &&
        clientWs.bufferedAmount <= PTY_WS_MAX_BUFFERED_BYTES
      ) {
        try {
          clientWs.send(payload);
        } catch {
          clients.delete(clientWs);
        }
      }
    }
  }

  public deliverExit(nodeId: string, name: string, exitCode: number | null): void {
    const key = `${nodeId}::${name}`;
    const clients = this.ptyClients.get(key);
    if (!clients || clients.size === 0) return;
    const payload = JSON.stringify({ type: "exit", exitCode });
    for (const clientWs of [...clients]) {
      if (clientWs.readyState === clientWs.OPEN) {
        try {
          clientWs.send(payload);
        } catch {
          clients.delete(clientWs);
        }
      }
    }
  }

  public async handlePtyProxySocket(
    ws: WebSocket,
    nodeId: string,
    name: string,
    opts: { cols?: number; rows?: number; cwd?: string; autoStart?: boolean; deviceId?: string },
  ): Promise<void> {
    if (!this.nodeBridge.isNodeConnected(nodeId)) {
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
    if (opts.deviceId) {
      this.clientDeviceIds.set(ws, opts.deviceId);
    }
    this.clientAlive.set(ws, true);
    ws.on("pong", () => {
      this.clientAlive.set(ws, true);
    });

    ws.on("message", (raw) => {
      this.clientAlive.set(ws, true);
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
        this.nodeBridge.sendNodeNotification(nodeId, "pty.input", { name, data: msg.data }, "control");
        return;
      }

      if (
        msg.type === "resize" &&
        typeof msg.cols === "number" &&
        typeof msg.rows === "number" &&
        Number.isFinite(msg.cols) &&
        Number.isFinite(msg.rows)
      ) {
        this.nodeBridge.sendNodeNotification(
          nodeId,
          "pty.resize",
          { name, cols: Math.trunc(msg.cols), rows: Math.trunc(msg.rows) },
          "control",
        );
      }
    });

    let clientClosed = false;
    const cleanup = () => {
      clientClosed = true;
      const set = this.ptyClients.get(key);
      if (!set) return;
      set.delete(ws);
      if (set.size === 0) {
        this.ptyClients.delete(key);
        if (this.nodeBridge.isNodeConnected(nodeId)) {
          this.nodeBridge.sendNodeNotification(nodeId, "pty.detach", { name }, "control");
        }
      }
    };

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      const attached = await this.nodeBridge.callNodeRpc<{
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
      if (clientClosed || ws.readyState !== ws.OPEN) {
        const remaining = this.ptyClients.get(key);
        if (!remaining || remaining.size === 0) {
          if (this.nodeBridge.isNodeConnected(nodeId)) {
            this.nodeBridge.sendNodeNotification(nodeId, "pty.detach", { name }, "control");
          }
        }
        return;
      }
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
    } catch (err) {
      if (!clientClosed && ws.readyState === ws.OPEN) {
        try {
          ws.send(
            JSON.stringify({
              type: "error",
              message: err instanceof Error ? err.message : String(err),
            }),
          );
          ws.close(1011, "PTY attach failed");
        } catch {
          // ignore
        }
      }
      cleanup();
    }
  }

  public closeAll(): void {
    this.stopHeartbeat();
    for (const set of this.ptyClients.values()) {
      for (const ws of set) ws.close();
    }
    this.ptyClients.clear();
  }
}
