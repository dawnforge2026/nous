import http from "node:http";
import net from "node:net";
import tls from "node:tls";
import type { Duplex } from "node:stream";

/**
 * Minimal zero-dependency HTTP `CONNECT` tunnel Agent for Node `ws`.
 * Allows `E2eeRelayCloudPort` and `E2eeRelayPeerClient` to dial `wss://` (or loopback `ws://`)
 * blind relays through a local outbound HTTP/HTTPS proxy (e.g. `http://127.0.0.1:7897`).
 */
export function createHttpConnectProxyAgent(
  proxyUrl: string,
  targetProtocol: "ws:" | "wss:",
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

  class HttpConnectProxyAgent extends http.Agent {
    public override createConnection(
      options: http.ClientRequestArgs & {
        servername?: string;
        rejectUnauthorized?: boolean;
      },
      callback?: (err: Error | null, stream: Duplex) => void,
    ): Duplex | null | undefined {
      const targetHost = String(options.hostname ?? options.host ?? "127.0.0.1");
      const targetPort = Number(options.port ?? (targetProtocol === "wss:" ? 443 : 80));
      const authority = targetHost.includes(":")
        ? `[${targetHost}]:${targetPort}`
        : `${targetHost}:${targetPort}`;

      const rawSocket: net.Socket =
        parsedProxy.protocol === "https:"
          ? tls.connect({ host: proxyHost, port: proxyPort, servername: proxyHost })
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
          const tlsSocket = tls.connect({
            socket: rawSocket,
            servername: options.servername ?? (net.isIP(targetHost) ? undefined : targetHost),
            rejectUnauthorized: options.rejectUnauthorized ?? true,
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

      // Return undefined so Node's http.Agent waits for `callback(null, tunnelSocket)` after HTTP CONNECT completes
      return undefined;
    }
  }

  return new HttpConnectProxyAgent({ keepAlive: false });
}
