import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";

export interface HttpConnectProxyAgentOptions {
  /** Whether to verify TLS certificate when tunneling `wss://` (defaults to `true`). */
  rejectUnauthorized?: boolean;
  /** Maximum milliseconds to complete proxy connect + HTTP CONNECT + upstream TLS handshake (default 15000; 0 disables). */
  connectTimeoutMs?: number;
}

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;

type ProxyConnectionOptions = http.ClientRequestArgs & {
  servername?: string;
  rejectUnauthorized?: boolean;
  signal?: AbortSignal;
};

function createAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(
    typeof reason === "string" && reason.trim().length > 0
      ? `PROXY_CONNECT_ABORTED: ${reason.trim()}`
      : "PROXY_CONNECT_ABORTED",
  );
  err.name = "AbortError";
  return err;
}

function extractTargetHost(options: ProxyConnectionOptions): string {
  if (typeof options.hostname === "string" && options.hostname.trim().length > 0) {
    return options.hostname.trim().replace(/^\[|\]$/g, "");
  }
  const rawHost = String(options.host ?? "127.0.0.1").trim();
  if (rawHost.startsWith("[")) {
    const endBracket = rawHost.indexOf("]");
    if (endBracket > 1) {
      return rawHost.slice(1, endBracket);
    }
  }
  const lastColon = rawHost.lastIndexOf(":");
  if (lastColon > 0 && rawHost.indexOf(":") === lastColon) {
    return rawHost.slice(0, lastColon);
  }
  return rawHost;
}

const noopSocketError = (): void => {
  // Intentional sink to prevent unhandled 'error' events during socket handoff or teardown.
};

function ensureErrorListener(emitter: {
  listenerCount(eventName: string): number;
  on(eventName: string, listener: () => void): unknown;
}): void {
  if (emitter.listenerCount("error") === 0) {
    emitter.on("error", noopSocketError);
  }
}

/**
 * Minimal zero-dependency HTTP `CONNECT` tunnel Agent for Node `ws`.
 * Allows `E2eeRelayCloudPort` and `E2eeRelayPeerClient` to dial `wss://` (or loopback `ws://`)
 * blind relays through a local outbound HTTP/HTTPS proxy (e.g. `http://127.0.0.1:7897`).
 *
 * Returns an `https.Agent` (`protocol === "https:"`) when `targetProtocol === "wss:"` so Node's
 * `https.request` accepts it without throwing `ERR_INVALID_PROTOCOL`, and an `http.Agent`
 * (`protocol === "http:"`) when `targetProtocol === "ws:"`.
 */
export function createHttpConnectProxyAgent(
  proxyUrl: string,
  targetProtocol: "ws:" | "wss:",
  agentOpts: HttpConnectProxyAgentOptions = {},
): http.Agent {
  const parsedProxy = new URL(proxyUrl);
  if (parsedProxy.protocol !== "http:" && parsedProxy.protocol !== "https:") {
    throw new Error(`Unsupported proxy protocol "${parsedProxy.protocol}" (expected http: or https:)`);
  }
  const proxyHost = parsedProxy.hostname.replace(/^\[|\]$/g, "");
  const proxyPort = parsedProxy.port
    ? Number.parseInt(parsedProxy.port, 10)
    : parsedProxy.protocol === "https:"
      ? 443
      : 80;
  const connectTimeoutMs =
    agentOpts.connectTimeoutMs !== undefined
      ? Math.max(0, agentOpts.connectTimeoutMs)
      : DEFAULT_CONNECT_TIMEOUT_MS;
  const proxyAuthHeader =
    parsedProxy.username || parsedProxy.password
      ? `Basic ${Buffer.from(
          `${decodeURIComponent(parsedProxy.username)}:${decodeURIComponent(parsedProxy.password)}`,
          "utf8",
        ).toString("base64")}`
      : null;

  const openTunnel = (
    options: ProxyConnectionOptions,
    callback?: (err: Error | null, stream: Duplex) => void,
  ): Duplex | null | undefined => {
    const signal = options.signal;
    if (signal?.aborted) {
      const abortErr = createAbortError(signal.reason);
      queueMicrotask(() => callback?.(abortErr, undefined as unknown as Duplex));
      return undefined;
    }

    const targetHost = extractTargetHost(options);
    const targetPort = Number(options.port ?? (targetProtocol === "wss:" ? 443 : 80));
    const authority = targetHost.includes(":")
      ? `[${targetHost}]:${targetPort}`
      : `${targetHost}:${targetPort}`;

    const rawSocket: net.Socket =
      parsedProxy.protocol === "https:"
        ? tls.connect({
            host: proxyHost,
            port: proxyPort,
            servername: net.isIP(proxyHost) ? undefined : proxyHost,
            rejectUnauthorized: agentOpts.rejectUnauthorized ?? true,
          })
        : net.connect({ host: proxyHost, port: proxyPort });

    let settled = false;
    let headerBuf = Buffer.alloc(0);
    let tlsSocket: tls.TLSSocket | null = null;
    let timeoutTimer: NodeJS.Timeout | null = null;
    const connectEvent = parsedProxy.protocol === "https:" ? "secureConnect" : "connect";

    const cleanupPendingGuards = () => {
      if (timeoutTimer) {
        clearTimeout(timeoutTimer);
        timeoutTimer = null;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const onAbort = () => {
      fail(createAbortError(signal?.reason));
    };

    const onConnect = () => {
      if (settled) return;
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(proxyAuthHeader ? [`Proxy-Authorization: ${proxyAuthHeader}`] : []),
        "Connection: keep-alive",
        "",
        "",
      ];
      rawSocket.write(lines.join("\r\n"));
    };

    const onRawError = (err: Error) => {
      fail(err);
    };

    const onEarlyClose = () => {
      fail(new Error("PROXY_CONNECT_CLOSED_EARLY"));
    };

    const onTlsError = (err: Error) => {
      fail(err);
    };

    const onTlsEarlyClose = () => {
      fail(new Error("PROXY_TLS_CLOSED_BEFORE_HANDSHAKE"));
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanupPendingGuards();
      rawSocket.removeListener(connectEvent, onConnect);
      rawSocket.removeListener("data", onData);
      rawSocket.removeListener("close", onEarlyClose);
      // Keep a silent error sink attached BEFORE removing onRawError / calling destroy()
      rawSocket.on("error", noopSocketError);
      rawSocket.removeListener("error", onRawError);
      if (tlsSocket) {
        tlsSocket.removeListener("close", onTlsEarlyClose);
        tlsSocket.on("error", noopSocketError);
        tlsSocket.removeListener("error", onTlsError);
        tlsSocket.destroy();
      }
      rawSocket.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };

    if (connectTimeoutMs > 0) {
      timeoutTimer = setTimeout(() => {
        fail(new Error("PROXY_CONNECT_TIMEOUT"));
      }, connectTimeoutMs);
      timeoutTimer.unref?.();
    }
    if (signal) {
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const onData = (chunk: Buffer) => {
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const sepIdx = headerBuf.indexOf("\r\n\r\n");
      if (sepIdx === -1) {
        if (headerBuf.byteLength > 16_384) {
          fail(new Error("PROXY_CONNECT_HEADER_TOO_LARGE"));
        }
        return;
      }
      rawSocket.removeListener("data", onData);
      rawSocket.removeListener("close", onEarlyClose);

      const headerText = headerBuf.subarray(0, sepIdx).toString("latin1");
      const remainder = headerBuf.subarray(sepIdx + 4);
      const statusLine = headerText.split("\r\n")[0] ?? "";
      const statusMatch = /^HTTP\/1\.[01]\s+(\d{3})/i.exec(statusLine);
      const statusCode = statusMatch ? Number.parseInt(statusMatch[1]!, 10) : 0;
      if (statusCode < 200 || statusCode >= 300) {
        fail(new Error(`PROXY_CONNECT_FAILED: ${statusLine || "Invalid proxy response"}`));
        return;
      }

      if (remainder.byteLength > 0) {
        rawSocket.unshift(remainder);
      }

      if (targetProtocol === "wss:") {
        const rawServername = (
          typeof options.servername === "string" && options.servername.trim().length > 0
            ? options.servername.trim()
            : targetHost
        ).replace(/^\[|\]$/g, "");
        const servername = net.isIP(rawServername) ? undefined : rawServername;
        const rejectUnauthorized =
          options.rejectUnauthorized ?? agentOpts.rejectUnauthorized ?? true;
        const upgraded = tls.connect({
          socket: rawSocket,
          ...(servername ? { servername } : {}),
          rejectUnauthorized,
        });
        tlsSocket = upgraded;
        // Guard tlsSocket immediately across TLS handshake AND callback handoff so an immediate
        // proxy/upstream TCP RST after HTTP 200 never emits an unhandled 'error' event.
        upgraded.on("error", onTlsError);
        upgraded.on("close", onTlsEarlyClose);
        upgraded.once("secureConnect", () => {
          if (settled) return;
          settled = true;
          cleanupPendingGuards();
          upgraded.removeListener("close", onTlsEarlyClose);
          rawSocket.on("error", noopSocketError);
          rawSocket.removeListener("error", onRawError);
          callback?.(null, upgraded);
          upgraded.removeListener("error", onTlsError);
          ensureErrorListener(upgraded);
        });
      } else {
        settled = true;
        cleanupPendingGuards();
        callback?.(null, rawSocket);
        rawSocket.removeListener("error", onRawError);
        ensureErrorListener(rawSocket);
      }
    };

    rawSocket.on("error", onRawError);
    rawSocket.on("close", onEarlyClose);
    rawSocket.on("data", onData);
    rawSocket.once(connectEvent, onConnect);

    // Return undefined so Node's Agent waits for `callback(null, tunnelSocket)` after HTTP CONNECT completes
    return undefined;
  };

  if (targetProtocol === "wss:") {
    class HttpsConnectProxyAgent extends https.Agent {
      public override createConnection(
        options: https.RequestOptions,
        callback?: (err: Error | null, stream: Duplex) => void,
      ): Duplex | null | undefined {
        return openTunnel(options as ProxyConnectionOptions, callback);
      }
    }
    return new HttpsConnectProxyAgent({ keepAlive: false });
  }

  class HttpConnectProxyAgent extends http.Agent {
    public override createConnection(
      options: http.ClientRequestArgs,
      callback?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      return openTunnel(options as ProxyConnectionOptions, callback);
    }
  }

  return new HttpConnectProxyAgent({ keepAlive: false });
}
