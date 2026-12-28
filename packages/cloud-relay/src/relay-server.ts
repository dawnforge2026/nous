import { randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocket, WebSocketServer } from "ws";
import { verifyRelayRegistration } from "./crypto.js";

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
  /** Maximum registered peers allowed per room (default 64). */
  maxPeersPerRoom?: number;
  /** Maximum concurrent WebSocket connections per client IP (default 64; 0 disables). */
  maxConnectionsPerIp?: number;
  /** Maximum upgrade attempts per minute per IP (default 600; 0 disables). */
  rateLimitPerMinute?: number;
  /** Trust `X-Forwarded-For` header for client IP extraction (default `false` to prevent spoofing). */
  trustProxy?: boolean;
  /** Maximum buffered bytes on target WebSocket before dropping forwarded frames (default 4 MiB; 0 disables). */
  maxTargetBufferedBytes?: number;
  /** Optional TLS credentials to serve `wss://` / `https://` directly. */
  tls?: { key: string | Buffer; cert: string | Buffer };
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
  start(): Promise<{ host: string; port: number; url: string; healthUrl: string }>;
  stop(): Promise<void>;
  getStats(): BlindRelayServerStats;
  readonly url: string;
  readonly healthUrl: string;
}

interface RegisteredClient {
  ws: WebSocket;
  roomId: string;
  role: "hub" | "peer";
  clientId: string;
  ip: string;
  lastActiveAt: number;
}

interface PendingChallenge {
  nonceB64: string;
  ip: string;
  issuedAt: number;
}

const DEFAULT_MAX_FRAME_BYTES = 1_048_576; // 1 MiB
const DEFAULT_IDLE_TIMEOUT_MS = 300_000; // 5 minutes
const DEFAULT_MAX_PEERS_PER_ROOM = 64;
const DEFAULT_MAX_CONNECTIONS_PER_IP = 64;
const DEFAULT_RATE_LIMIT_PER_MINUTE = 600;
const DEFAULT_MAX_TARGET_BUFFERED_BYTES = 4 * 1024 * 1024; // 4 MiB
const SAFE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/;

function extractClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const xff = req.headers["x-forwarded-for"];
    if (typeof xff === "string" && xff.trim()) {
      return xff.split(",")[0]!.trim();
    }
  }
  return req.socket.remoteAddress ?? "unknown";
}

/**
 * Minimal Zero-Knowledge Blind Relay Server over HTTP + WebSocket:
 * - Possesses ZERO long-term or ephemeral session keys
 * - NEVER decrypts or inspects application payloads
 * - Enforces Ed25519 challenge-response registration (`nous-relay-reg-v1|<role>|<roomId>|<clientId>|<nonceB64>`)
 *   to prevent room-hijack / kick-DoS spoofing without breaking zero-knowledge guarantees
 * - Routes opaque JSON/ciphertext envelopes between authenticated participants inside the same room
 * - Exposes HTTP `GET /healthz`, per-room max peer cap, per-IP rate limiting, frame size limits, and idle timeouts
 */
export function createBlindRelayServer(
  opts: BlindRelayServerOptions = {},
): BlindRelayServerHandle {
  const host = opts.host ?? "127.0.0.1";
  const requestedPort = opts.port ?? 0;
  const maxFrameBytes = Math.max(1024, opts.maxFrameBytes ?? DEFAULT_MAX_FRAME_BYTES);
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const maxPeersPerRoom = Math.max(2, opts.maxPeersPerRoom ?? DEFAULT_MAX_PEERS_PER_ROOM);
  const maxConnectionsPerIp = Math.max(0, opts.maxConnectionsPerIp ?? DEFAULT_MAX_CONNECTIONS_PER_IP);
  const rateLimitPerMinute = Math.max(0, opts.rateLimitPerMinute ?? DEFAULT_RATE_LIMIT_PER_MINUTE);
  const trustProxy = opts.trustProxy === true;
  const maxTargetBufferedBytes = Math.max(
    0,
    opts.maxTargetBufferedBytes ?? DEFAULT_MAX_TARGET_BUFFERED_BYTES,
  );

  let httpServer: Server | null = null;
  let wss: WebSocketServer | null = null;
  let idleTimer: NodeJS.Timeout | null = null;
  let boundPort = requestedPort;
  let forwardedFrames = 0;
  let droppedFrames = 0;

  // roomId -> Map<clientId, RegisteredClient>
  const rooms = new Map<string, Map<string, RegisteredClient>>();
  const clientBySocket = new Map<WebSocket, RegisteredClient>();
  const challengeBySocket = new Map<WebSocket, PendingChallenge>();
  const connectionsByIp = new Map<string, number>();
  // Sliding 60s window timestamps per IP for upgrade rate limiting
  const upgradeHitsByIp = new Map<string, number[]>();

  function safeSend(ws: WebSocket, msg: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }

  function decrementIpCount(ip: string): void {
    const cur = connectionsByIp.get(ip) ?? 0;
    if (cur <= 1) {
      connectionsByIp.delete(ip);
    } else {
      connectionsByIp.set(ip, cur - 1);
    }
  }

  function checkAndRecordRateLimit(ip: string, now: number): boolean {
    if (rateLimitPerMinute <= 0) return true;
    const cutoff = now - 60_000;
    const list = upgradeHitsByIp.get(ip) ?? [];
    const pruned = list.filter((ts) => ts > cutoff);
    if (pruned.length >= rateLimitPerMinute) {
      upgradeHitsByIp.set(ip, pruned);
      return false;
    }
    pruned.push(now);
    upgradeHitsByIp.set(ip, pruned);
    return true;
  }

  function unregister(ws: WebSocket): void {
    const pending = challengeBySocket.get(ws);
    if (pending) {
      challengeBySocket.delete(ws);
      decrementIpCount(pending.ip);
    }
    const client = clientBySocket.get(ws);
    if (!client) return;
    clientBySocket.delete(ws);
    if (!pending) {
      decrementIpCount(client.ip);
    }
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

  function dialHost(): string {
    return host === "0.0.0.0" || host === "::" ? "127.0.0.1" : host;
  }

  const hasTls = Boolean(opts.tls);

  return {
    get url(): string {
      return `${hasTls ? "wss" : "ws"}://${dialHost()}:${boundPort}`;
    },

    get healthUrl(): string {
      return `${hasTls ? "https" : "http"}://${dialHost()}:${boundPort}/healthz`;
    },

    getStats(): BlindRelayServerStats {
      return {
        activeConnections: clientBySocket.size,
        activeRooms: rooms.size,
        forwardedFrames,
        droppedFrames,
      };
    },

    async start(): Promise<{ host: string; port: number; url: string; healthUrl: string }> {
      if (httpServer && wss) {
        return { host, port: boundPort, url: this.url, healthUrl: this.healthUrl };
      }

      wss = new WebSocketServer({
        noServer: true,
        maxPayload: maxFrameBytes,
      });

      const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
        const reqPath = (req.url ?? "/").split("?")[0];
        if (req.method === "GET" && reqPath === "/healthz") {
          const payload = JSON.stringify({
            ok: true,
            activeConnections: clientBySocket.size,
            activeRooms: rooms.size,
            forwardedFrames,
            droppedFrames,
            timestamp: Date.now(),
          });
          res.writeHead(200, {
            "content-type": "application/json; charset=utf-8",
            "content-length": Buffer.byteLength(payload),
            "cache-control": "no-store",
          });
          res.end(payload);
          return;
        }
        const body = JSON.stringify({ error: "NOT_FOUND" });
        res.writeHead(404, {
          "content-type": "application/json; charset=utf-8",
          "content-length": Buffer.byteLength(body),
        });
        res.end(body);
      };

      httpServer = opts.tls
        ? (createHttpsServer(opts.tls, requestHandler) as unknown as Server)
        : createServer(requestHandler);

      httpServer.on("upgrade", (req, socket, head) => {
        const ip = extractClientIp(req, trustProxy);
        const now = Date.now();
        if (!checkAndRecordRateLimit(ip, now)) {
          droppedFrames += 1;
          const body = JSON.stringify({ error: "RATE_LIMITED" });
          socket.write(
            `HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          socket.destroy();
          return;
        }
        const currentIpConns = connectionsByIp.get(ip) ?? 0;
        if (maxConnectionsPerIp > 0 && currentIpConns >= maxConnectionsPerIp) {
          droppedFrames += 1;
          const body = JSON.stringify({ error: "TOO_MANY_CONNECTIONS" });
          socket.write(
            `HTTP/1.1 429 Too Many Requests\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
          );
          socket.destroy();
          return;
        }

        wss!.handleUpgrade(req, socket, head, (ws) => {
          wss!.emit("connection", ws, req, ip);
        });
      });

      await new Promise<void>((resolveReady, rejectReady) => {
        httpServer!.once("listening", () => resolveReady());
        httpServer!.once("error", rejectReady);
        httpServer!.listen(requestedPort, host);
      });

      const addr = httpServer.address() as AddressInfo;
      boundPort = addr.port;

      wss.on("connection", (ws: WebSocket, _req: IncomingMessage, ipArg?: string) => {
        const ip = ipArg ?? "unknown";
        const connectedAt = Date.now();
        let lastSeen = connectedAt;

        connectionsByIp.set(ip, (connectionsByIp.get(ip) ?? 0) + 1);
        const nonceB64 = randomBytes(32).toString("base64");
        challengeBySocket.set(ws, { nonceB64, ip, issuedAt: connectedAt });
        safeSend(ws, { type: "challenge", nonceB64 });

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
            const pending = challengeBySocket.get(ws);
            if (!pending) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "CHALLENGE_REQUIRED" });
              return;
            }

            const roomId = typeof msg.roomId === "string" ? msg.roomId.trim() : "";
            const clientId = typeof msg.clientId === "string" ? msg.clientId.trim() : "";
            const role = msg.role === "hub" || msg.role === "peer" ? msg.role : null;
            const publicKeyPem = typeof msg.publicKeyPem === "string" ? msg.publicKeyPem.trim() : "";
            const signatureB64 = typeof msg.signatureB64 === "string" ? msg.signatureB64.trim() : "";

            if (
              !role ||
              !SAFE_ID_RE.test(roomId) ||
              !SAFE_ID_RE.test(clientId) ||
              !publicKeyPem ||
              !signatureB64
            ) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "INVALID_REGISTRATION" });
              return;
            }

            const verified = verifyRelayRegistration({
              role,
              roomId,
              clientId,
              nonceB64: pending.nonceB64,
              publicKeyPem,
              signatureB64,
            });
            if (!verified.ok) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: verified.reason });
              return;
            }

            let room = rooms.get(roomId);
            if (!room) {
              room = new Map();
              rooms.set(roomId, room);
            }

            const prev = room.get(clientId);
            if (!prev && room.size >= maxPeersPerRoom) {
              droppedFrames += 1;
              safeSend(ws, { type: "error", code: "ROOM_FULL" });
              return;
            }

            // Consume single-use challenge once verified
            challengeBySocket.delete(ws);

            // Replace stale socket with the SAME cryptographically proven clientId cleanly
            if (prev && prev.ws !== ws) {
              clientBySocket.delete(prev.ws);
              decrementIpCount(prev.ip);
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
              ip,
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
            if (maxTargetBufferedBytes > 0 && target.ws.bufferedAmount > maxTargetBufferedBytes) {
              droppedFrames += 1;
              safeSend(ws, { type: "undeliverable", to, reason: "TARGET_BACKPRESSURE" });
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

      if (idleTimeoutMs > 0 || rateLimitPerMinute > 0) {
        const sweepMs =
          idleTimeoutMs > 0
            ? Math.max(250, Math.min(30_000, Math.floor(idleTimeoutMs / 2)))
            : 60_000;
        idleTimer = setInterval(() => {
          const now = Date.now();
          if (idleTimeoutMs > 0) {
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
            for (const [sock, pending] of [...challengeBySocket.entries()]) {
              if (now - pending.issuedAt > Math.min(idleTimeoutMs, 30_000)) {
                unregister(sock);
                try {
                  sock.close(1008, "REGISTRATION_TIMEOUT");
                } catch {
                  // Best effort
                }
              }
            }
          }
          // Prune stale sliding-window rate-limit entries to prevent unbounded memory growth
          const rateCutoff = now - 60_000;
          for (const [ipKey, hits] of [...upgradeHitsByIp.entries()]) {
            const active = hits.filter((ts) => ts > rateCutoff);
            if (active.length === 0) {
              upgradeHitsByIp.delete(ipKey);
            } else if (active.length !== hits.length) {
              upgradeHitsByIp.set(ipKey, active);
            }
          }
        }, sweepMs);
        idleTimer.unref?.();
      }

      return { host, port: boundPort, url: this.url, healthUrl: this.healthUrl };
    },

    async stop(): Promise<void> {
      if (idleTimer) {
        clearInterval(idleTimer);
        idleTimer = null;
      }
      for (const sock of [...clientBySocket.keys(), ...challengeBySocket.keys()]) {
        try {
          sock.close(1001, "RELAY_SHUTDOWN");
        } catch {
          // Best effort
        }
      }
      clientBySocket.clear();
      challengeBySocket.clear();
      rooms.clear();
      connectionsByIp.clear();
      upgradeHitsByIp.clear();
      if (wss) {
        await new Promise<void>((resolveClose) => wss!.close(() => resolveClose()));
        wss = null;
      }
      if (httpServer) {
        await new Promise<void>((resolveClose) => httpServer!.close(() => resolveClose()));
        httpServer = null;
      }
    },
  };
}
