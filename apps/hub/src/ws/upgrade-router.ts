import type { ServerType } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import type { BrowserStreamMode, ClientDeviceScope } from "@nous/protocol";
import {
  inspectNodeUpgradeTransport,
  isLoopbackRemoteAddress,
  type NodeTransportSecurityInfo,
} from "../desktop-cua-helpers.js";

export interface WsUpgradeAuthResult {
  authorized: boolean;
  kind?: "admin" | "device" | "none";
  deviceId?: string;
  scopes?: ClientDeviceScope[];
}

export interface WsUpgradeRouterDeps {
  getBoundPort: () => number;
  isOriginAllowed: (
    origin: string,
    requestHost?: string,
    requestScheme?: "http:" | "https:",
  ) => boolean;
  isControlRequestAuthorized: (
    headers: { authorization?: string; cookie?: string },
    queryToken?: string | null,
  ) => boolean;
  resolveControlAuth?: (
    headers: { authorization?: string; cookie?: string },
    queryToken?: string | null,
  ) => WsUpgradeAuthResult;
  handleNodeSocket: (
    ws: WebSocket,
    upgradeAuthHeader?: string,
    transportInfo?: NodeTransportSecurityInfo,
  ) => void;
  handleUiSocket: (ws: WebSocket, opts?: { deviceId?: string }) => void;
  handleBrowserProxySocket: (
    ws: WebSocket,
    nodeId: string,
    profileId: string,
    opts: {
      maxFps: number;
      mode: BrowserStreamMode;
      forceSpectate?: boolean;
      deviceId?: string;
      leaseId?: string;
      takeoverId?: string;
    },
  ) => Promise<void>;
  handleMobileProxySocket?: (
    ws: WebSocket,
    nodeId: string,
    deviceId: string,
    opts: {
      maxFps: number;
      quality: number;
      maxWidth: number;
      format: "jpeg" | "png";
      authDeviceId?: string;
    },
  ) => Promise<void>;
  handlePtyProxySocket: (
    ws: WebSocket,
    nodeId: string,
    name: string,
    opts: { cols?: number; rows?: number; cwd?: string; autoStart?: boolean; deviceId?: string },
  ) => Promise<void>;
  /** Optional dedicated WebSocketServer for `/ws/node` (16 MiB maxPayload vs 1 MiB for client sockets). */
  nodeWss?: WebSocketServer;
}

function isReadOnlyDeviceAuth(auth: WsUpgradeAuthResult): boolean {
  if (auth.kind !== "device") return false;
  const scopes = auth.scopes ?? [];
  return !scopes.includes("full") && !scopes.includes("admin");
}

function rejectUpgrade(socket: Duplex, status: 400 | 401 | 403, error: string): void {
  const statusText =
    status === 400 ? "Bad Request" : status === 401 ? "Unauthorized" : "Forbidden";
  const body = JSON.stringify({ error });
  try {
    if (!socket.destroyed) {
      socket.write(
        `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
      );
    }
  } catch {
    // Ignore write errors on closing sockets
  } finally {
    if (!socket.destroyed) {
      socket.destroy();
    }
  }
}

function resolveUpgradeRequestScheme(req: IncomingMessage): "http:" | "https:" {
  const socketEncrypted = Boolean(
    (req.socket as { encrypted?: boolean } | undefined)?.encrypted,
  );
  if (socketEncrypted) return "https:";
  const xfProtoRaw = req.headers["x-forwarded-proto"];
  const xfProtoFirst = (Array.isArray(xfProtoRaw) ? xfProtoRaw[0] : xfProtoRaw)
    ?.split(",")[0]
    ?.trim()
    .toLowerCase();
  if (xfProtoFirst === "https" && isLoopbackRemoteAddress(req.socket?.remoteAddress)) {
    return "https:";
  }
  return "http:";
}

/**
 * Single HTTP `upgrade` dispatcher for `/ws/node`, `/ws/ui`, `/ws/browser/:nodeId/:profileId`,
 * and `/ws/pty/:nodeId/:name` with strict Origin CORS and control-plane auth checks.
 */
export function attachWsUpgradeRouter(
  server: ServerType,
  wss: WebSocketServer,
  deps: WsUpgradeRouterDeps,
): void {
  server.on("upgrade", (req: IncomingMessage, socket, head) => {
    try {
      const reqHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
      const reqScheme = resolveUpgradeRequestScheme(req);
      const fullUrl = new URL(req.url ?? "/", `http://${reqHost ?? `127.0.0.1:${deps.getBoundPort()}`}`);
      const urlPath = fullUrl.pathname;

      if (urlPath === "/ws/node") {
        const upgradeAuth =
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
        const transportInfo = inspectNodeUpgradeTransport(req);
        const targetNodeWss = deps.nodeWss ?? wss;
        targetNodeWss.handleUpgrade(req, socket, head, (ws) => {
          deps.handleNodeSocket(ws, upgradeAuth, transportInfo);
        });
        return;
      }

      const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
      if (origin && !deps.isOriginAllowed(origin, reqHost, reqScheme)) {
        rejectUpgrade(socket, 403, "CORS_ORIGIN_DENIED");
        return;
      }

      const resolveUpgradeAuth = (): WsUpgradeAuthResult => {
        const authHeaders = {
          authorization:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
        };
        const queryToken = fullUrl.searchParams.get("token");
        return deps.resolveControlAuth
          ? deps.resolveControlAuth(authHeaders, queryToken)
          : { authorized: deps.isControlRequestAuthorized(authHeaders, queryToken) };
      };

      if (urlPath === "/ws/ui") {
        const authRes = resolveUpgradeAuth();
        if (!authRes.authorized) {
          rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => {
          deps.handleUiSocket(ws, authRes.deviceId ? { deviceId: authRes.deviceId } : undefined);
        });
        return;
      }

      const browserMatch = /^\/ws\/browser\/([^/]+)\/([^/]+)$/.exec(urlPath);
      if (browserMatch) {
        const authRes = resolveUpgradeAuth();
        if (!authRes.authorized) {
          rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        const forceSpectate = isReadOnlyDeviceAuth(authRes);
        const nodeId = decodeURIComponent(browserMatch[1]!);
        const profileId = decodeURIComponent(browserMatch[2]!);
        const rawMaxFps = Number(fullUrl.searchParams.get("maxFps") ?? 15);
        const maxFps = Number.isFinite(rawMaxFps) ? Math.max(1, Math.min(30, Math.trunc(rawMaxFps))) : 15;
        const rawMode = fullUrl.searchParams.get("mode")?.trim().toLowerCase();
        const mode: BrowserStreamMode =
          forceSpectate || rawMode === "spectate" ? "spectate" : "interactive";
        const leaseId =
          fullUrl.searchParams.get("lease")?.trim() ||
          fullUrl.searchParams.get("leaseId")?.trim() ||
          undefined;
        const takeoverId =
          fullUrl.searchParams.get("takeover")?.trim() ||
          fullUrl.searchParams.get("takeoverId")?.trim() ||
          undefined;
        wss.handleUpgrade(req, socket, head, (ws) => {
          void deps.handleBrowserProxySocket(ws, nodeId, profileId, {
            maxFps,
            mode,
            ...(forceSpectate ? { forceSpectate: true } : {}),
            ...(authRes.deviceId ? { deviceId: authRes.deviceId } : {}),
            ...(leaseId ? { leaseId } : {}),
            ...(takeoverId ? { takeoverId } : {}),
          });
        });
        return;
      }

      const mobileMatch = /^\/ws\/mobile\/([^/]+)\/([^/]+)$/.exec(urlPath);
      if (mobileMatch && deps.handleMobileProxySocket) {
        const authRes = resolveUpgradeAuth();
        if (!authRes.authorized) {
          rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        const nodeId = decodeURIComponent(mobileMatch[1]!);
        const deviceId = decodeURIComponent(mobileMatch[2]!);
        const rawMaxFps = Number(fullUrl.searchParams.get("maxFps") ?? 5);
        const maxFps = Number.isFinite(rawMaxFps)
          ? Math.max(1, Math.min(15, Math.trunc(rawMaxFps)))
          : 5;
        const rawQuality = Number(fullUrl.searchParams.get("quality") ?? 70);
        const quality = Number.isFinite(rawQuality)
          ? Math.max(30, Math.min(90, Math.trunc(rawQuality)))
          : 70;
        const rawMaxWidth = Number(fullUrl.searchParams.get("maxWidth") ?? 720);
        const maxWidth = Number.isFinite(rawMaxWidth)
          ? Math.max(320, Math.min(1280, Math.trunc(rawMaxWidth)))
          : 720;
        const rawFormat = fullUrl.searchParams.get("format")?.trim().toLowerCase();
        const format: "jpeg" | "png" = rawFormat === "png" ? "png" : "jpeg";
        const handler = deps.handleMobileProxySocket;
        wss.handleUpgrade(req, socket, head, (ws) => {
          void handler(ws, nodeId, deviceId, {
            maxFps,
            quality,
            maxWidth,
            format,
            ...(authRes.deviceId ? { authDeviceId: authRes.deviceId } : {}),
          });
        });
        return;
      }

      const ptyMatch = /^\/ws\/pty\/([^/]+)\/([^/]+)$/.exec(urlPath);
      if (ptyMatch) {
        const authRes = resolveUpgradeAuth();
        if (!authRes.authorized) {
          rejectUpgrade(socket, 401, "UNAUTHORIZED");
          return;
        }
        if (isReadOnlyDeviceAuth(authRes)) {
          rejectUpgrade(socket, 403, "FORBIDDEN_SCOPE");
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
        wss.handleUpgrade(req, socket, head, (ws) => {
          void deps.handlePtyProxySocket(ws, nodeId, name, {
            cols,
            rows,
            cwd: cwdParam,
            autoStart,
            ...(authRes.deviceId ? { deviceId: authRes.deviceId } : {}),
          });
        });
        return;
      }

      socket.destroy();
    } catch {
      rejectUpgrade(socket, 400, "BAD_REQUEST");
    }
  });
}
