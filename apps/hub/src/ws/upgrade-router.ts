import type { ServerType } from "@hono/node-server";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket, WebSocketServer } from "ws";
import type { BrowserStreamMode } from "@nous/protocol";
import {
  inspectNodeUpgradeTransport,
  type NodeTransportSecurityInfo,
} from "../desktop-cua-helpers.js";

export interface WsUpgradeAuthResult {
  authorized: boolean;
  deviceId?: string;
}

export interface WsUpgradeRouterDeps {
  getBoundPort: () => number;
  isOriginAllowed: (origin: string, requestHost?: string) => boolean;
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
      leaseId?: string;
      takeoverId?: string;
    },
  ) => Promise<void>;
  handlePtyProxySocket: (
    ws: WebSocket,
    nodeId: string,
    name: string,
    opts: { cols?: number; rows?: number; cwd?: string; autoStart?: boolean },
  ) => Promise<void>;
}

function rejectUpgrade(socket: Duplex, status: 401 | 403, error: string): void {
  const statusText = status === 401 ? "Unauthorized" : "Forbidden";
  const body = JSON.stringify({ error });
  socket.write(
    `HTTP/1.1 ${status} ${statusText}\r\nContent-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\nConnection: close\r\n\r\n${body}`,
  );
  socket.destroy();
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
    const reqHost = typeof req.headers.host === "string" ? req.headers.host : undefined;
    const fullUrl = new URL(req.url ?? "/", `http://${reqHost ?? `127.0.0.1:${deps.getBoundPort()}`}`);
    const urlPath = fullUrl.pathname;

    if (urlPath === "/ws/node") {
      const upgradeAuth =
        typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
      const transportInfo = inspectNodeUpgradeTransport(req);
      wss.handleUpgrade(req, socket, head, (ws) => {
        deps.handleNodeSocket(ws, upgradeAuth, transportInfo);
      });
      return;
    }

    const origin = typeof req.headers.origin === "string" ? req.headers.origin : undefined;
    if (origin && !deps.isOriginAllowed(origin, reqHost)) {
      rejectUpgrade(socket, 403, "CORS_ORIGIN_DENIED");
      return;
    }

    if (urlPath === "/ws/ui") {
      const authHeaders = {
        authorization:
          typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
        cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
      };
      const queryToken = fullUrl.searchParams.get("token");
      const authRes: WsUpgradeAuthResult = deps.resolveControlAuth
        ? deps.resolveControlAuth(authHeaders, queryToken)
        : { authorized: deps.isControlRequestAuthorized(authHeaders, queryToken) };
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
      const authed = deps.isControlRequestAuthorized(
        {
          authorization:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
        },
        fullUrl.searchParams.get("token"),
      );
      if (!authed) {
        rejectUpgrade(socket, 401, "UNAUTHORIZED");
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
      wss.handleUpgrade(req, socket, head, (ws) => {
        void deps.handleBrowserProxySocket(ws, nodeId, profileId, {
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
      const authed = deps.isControlRequestAuthorized(
        {
          authorization:
            typeof req.headers.authorization === "string" ? req.headers.authorization : undefined,
          cookie: typeof req.headers.cookie === "string" ? req.headers.cookie : undefined,
        },
        fullUrl.searchParams.get("token"),
      );
      if (!authed) {
        rejectUpgrade(socket, 401, "UNAUTHORIZED");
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
        void deps.handlePtyProxySocket(ws, nodeId, name, { cols, rows, cwd: cwdParam, autoStart });
      });
      return;
    }

    socket.destroy();
  });
}
