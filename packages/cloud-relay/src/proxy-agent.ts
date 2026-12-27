import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";

export interface HttpConnectProxyAgentOptions {
  /** Whether to verify TLS certificate when tunneling `wss://` (defaults to `true`). */
  rejectUnauthorized?: boolean;
}

type ProxyConnectionOptions = http.ClientRequestArgs & {
  servername?: string;
  rejectUnauthorized?: boolean;
};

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
  const proxyHost = parsedProxy.hostname;
  const proxyPort = parsedProxy.port
    ? Number.parseInt(parsedProxy.port, 10)
    : parsedProxy.protocol === "https:"
      ? 443
      : 80;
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

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      rawSocket.removeAllListeners();
      rawSocket.destroy();
      callback?.(err, undefined as unknown as Duplex);
    };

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
      rawSocket.removeListener("error", fail);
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

      settled = true;
      if (remainder.byteLength > 0) {
        rawSocket.unshift(remainder);
      }

      if (targetProtocol === "wss:") {
        const rawServername =
          typeof options.servername === "string" && options.servername.trim().length > 0
            ? options.servername.trim()
            : targetHost;
        const servername = net.isIP(rawServername) ? undefined : rawServername;
        const rejectUnauthorized =
          options.rejectUnauthorized ?? agentOpts.rejectUnauthorized ?? true;
        const tlsSocket = tls.connect({
          socket: rawSocket,
          ...(servername ? { servername } : {}),
          rejectUnauthorized,
        });
        callback?.(null, tlsSocket);
      } else {
        callback?.(null, rawSocket);
      }
    };

    const onEarlyClose = () => {
      fail(new Error("PROXY_CONNECT_CLOSED_EARLY"));
    };

    rawSocket.on("error", fail);
    rawSocket.on("close", onEarlyClose);
    rawSocket.on("data", onData);

    const connectEvent = parsedProxy.protocol === "https:" ? "secureConnect" : "connect";
    rawSocket.once(connectEvent, () => {
      const lines = [
        `CONNECT ${authority} HTTP/1.1`,
        `Host: ${authority}`,
        ...(proxyAuthHeader ? [`Proxy-Authorization: ${proxyAuthHeader}`] : []),
        "Connection: keep-alive",
        "",
        "",
      ];
      rawSocket.write(lines.join("\r\n"));
    });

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
