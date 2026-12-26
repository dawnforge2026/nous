import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";

export interface BlindRelayObservedFrame {
  roomId: string;
  fromId: string;
  toId: string;
  rawPayload: string;
  byteLength: number;
  timestamp: number;
}

export interface BlindRelayServerOptions {
  host?: string;
  port?: number;
  /** Maximum permitted WebSocket frame byte size (default 1 MiB). */
  maxFrameBytes?: number;
  /** Idle connection timeout in milliseconds (default 5 minutes; 0 disables). */
  idleTimeoutMs?: number;
  /** Optional observer called with opaque forwarded wire frames (for auditing/testing). */
  onOpaqueFrame?: (frame: BlindRelayObservedFrame) => void;
}

export interface BlindRelayServerStats {
  activeConnections: number;
  activeRooms: number;
  forwardedFrames: number;
  droppedFrames: number;
}

export interface BlindRelayServerHandle {
  start(): Promise<{ host: string; port: number; url: string }>;
  stop(): Promise<void>;
  getStats(): BlindRelayServerStats;
  readonly url: string;
}

interface RegisteredClient {
  ws: WebSocket;
  roomId: string;
  role: "hub" | "peer";
  clientId: string;
  lastActiveAt: number;
}

const DEFAULT_MAX_FRAME_BYTES = 1_048_576; // 1 MiB
const DEFAULT_IDLE_TIMEOUT_MS = 300_000; // 5 minutes
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

/**
 * Minimal Zero-Knowledge Blind Relay Server over WebSocket:
 * - Possesses ZERO long-term or ephemeral session keys
 * - NEVER decrypts or inspects application payloads
 * - Routes opaque JSON/ciphertext envelopes between registered participants inside the same room
 * - Enforces strict frame size limits and idle timeouts
 */
export function createBlindRelayServer(
  opts: BlindRelayServerOptions = {},
): BlindRelayServerHandle {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 0;
  const maxFrameBytes = Math.max(1024, opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;

  let wss: WebSocketServer | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let boundPort = requestedPort;
  let forwardedFrames = 0;
  let droppedFrames = 0;

  // roomId -> Map<clientId, RegisteredClient>
  const rooms = new Map<string, Map<string, RegisteredClient>>();
  const clientBySocket = new Map<WebSocket, RegisteredClient>();

  function safeSend(ws: WebSocket, msg: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  function unregister(ws: WebSocket): void {
    const client = clientBySocket.get(ws);
    if (!client) return;
    clientBySocket.delete(ws);
    const room = rooms.get(client.roomId);
    if (room) {
      if (room.get(client.clientId)?.ws === ws) {
        room.delete(client.clientId);
      }
      if (room.size === 0) {
        rooms.delete(client.roomId);
      }
    }
  }

  function findTarget(room: Map<string, RegisteredClient>, to: string): RegisteredClient | undefined {
    const direct = room.get(to);
    if (direct) return direct;
    if (to === "hub") {
      for (const candidate of room.values()) {
        if (candidate.role === "hub") return candidate;
      }
    }
    return undefined;
  }

  return {
    get url(): string {
      const dialHost = host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
      return `ws://${dialHost}:${boundPort}`;
    },

    getStats(): BlindRelayServerStats {
      return {
        activeConnections: clientBySocket.size,
        activeRooms: rooms.size,
        forwardedFrames,
        droppedFrames,
      };
    },

    async start(): Promise<{ host: string; port: number; url: string }> {
      if (wss) {
        return { host, port: boundPort, url: this.url };
      }
      wss = new WebSocketServer({
        host,
        port: requestedPort,
        maxPayload: maxFrameBytes,
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        wss!.once("listening", () => resolveReady());
        wss!.once("error", rejectReady);
      });

      const addr = wss.address() as AddressInfo;
      boundPort = addr.port;

      wss.on("connection", (ws) => {
        const connectedAt = Date.now();
        let lastSeen = connectedAt;

        ws.on("message", (rawData) => {
          const buf =
            typeof rawData === "string"
              ? Buffer.from(rawData, "utf8")
              : Buffer.isBuffer(rawData)
                ? rawData
                : Array.isArray(rawData)
                  ? Buffer.concat(rawData)
                  : Buffer.from(rawData);

          if (buf.byteLength > maxFrameBytes) {
            droppedFrames += 1;
            ws.close(1009, "FRAME_TOO_LARGE");
            return;
          }

          lastSeen = Date.now();
          const reg = clientBySocket.get(ws);
          if (reg) reg.lastActiveAt = lastSeen;

          const text = buf.toString("utf8");
          let msg: Record<string, unknown>;
          try {
            const parsed = JSON.parse(text) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "INVALID_MESSAGE" });
              return;
            }
            msg = parsed as Record<string, unknown>;
          } catch {
            droppedFrames += 1;
            safeSend(ws, { type: "error", code: "INVALID_JSON" });
            return;
          }

          if (msg.type === "ping") {
            safeSend(ws, { type: "pong", timestamp: lastSeen });
            return;
          }

          if (msg.type === "register") {
            const roomId = typeof msg.roomId === "string" ? msg.roomId.trim() : "";
            const clientId = typeof msg.clientId === "string" ? msg.clientId.trim() : "";
            const role = msg.role === "hub" || msg.role === "peer" ? msg.role : null;

            if (!role || !SAFE_ID_RE.test(roomId) || !SAFE_ID_RE.test(clientId)) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "INVALID_REGISTRATION" });
              return;
            }

            unregister(ws);
            let room = rooms.get(roomId);
            if (!room) {
              room = new Map();
              rooms.set(roomId, room);
            }
            // Replace stale socket with same clientId cleanly
            const prev = room.get(clientId);
            if (prev && prev.ws !== ws) {
              clientBySocket.delete(prev.ws);
              try {
                prev.ws.close(1000, "REPLACED_BY_NEW_CONNECTION");
              } catch {
                // Ignore close errors
              }
            }

            const entry: RegisteredClient = {
              ws,
              roomId,
              role,
              clientId,
              lastActiveAt: lastSeen,
            };
            room.set(clientId, entry);
            clientBySocket.set(ws, entry);
            safeSend(ws, { type: "registered", roomId, role, clientId });
            return;
          }

          if (msg.type === "forward") {
            const sender = clientBySocket.get(ws);
            if (!sender) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "NOT_REGISTERED" });
              return;
            }
            const to = typeof msg.to === "string" ? msg.to.trim() : "";
            if (!to) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "MISSING_TARGET" });
              return;
            }
            const room = rooms.get(sender.roomId);
            const target = room ? findTarget(room, to) : undefined;
            if (!target || target.ws.readyState !== WebSocket.OPEN) {
              droppedFrames += 1;
              safeSend(ws, { type: "undeliverable", to, reason: "TARGET_OFFLINE" });
              return;
            }
            const wireForward = JSON.stringify({
              type: "forward",
              from: sender.clientId,
              fromRole: sender.role,
              data: msg.data,
            });
            target.ws.send(wireForward);
            forwardedFrames += 1;
            opts.onOpaqueFrame?.({
              roomId: sender.roomId,
              fromId: sender.clientId,
              toId: target.clientId,
              rawPayload: wireForward,
              byteLength: Buffer.byteLength(wireForward, "utf8"),
              timestamp: lastSeen,
            });
            return;
          }

          droppedFrames += 1;
          safeSend(ws, { type: "error", code: "UNSUPPORTED_MESSAGE_TYPE" });
        });

        ws.on("close", () => unregister(ws));
        ws.on("error", () => unregister(ws));
      });

      if (idleTimeoutMs > 0) {
        const sweepMs = Math.max(250, Math.min(30_000, Math.floor(idleTimeoutMs / 2)));
        idleTimer = setInterval(() => {
          const now = Date.now();
          for (const [sock, client] of [...clientBySocket.entries()]) {
            if (now - client.lastActiveAt > idleTimeoutMs) {
              unregister(sock);
              try {
                sock.close(1000, "IDLE_TIMEOUT");
              } catch {
                // Best effort
              }
            }
          }
        }, sweepMs);
        idleTimer.unref?.();
      }

      return { host, port: boundPort, url: this.url };
    },

    async stop(): Promise<void> {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      for (const sock of [...clientBySocket.keys()]) {
        try {
          sock.close(1001, "RELAY_SHUTDOWN");
        } catch {
          // Best effort
        }
      }
      clientBySocket.clear();
      rooms.clear();
      if (wss) {
        await new Promise<void>((resolveClose) => wss!.close(() => resolveClose()));
        wss = null;
      }
    },
  };
}
