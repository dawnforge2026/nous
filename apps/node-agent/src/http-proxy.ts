import http from "node:http";

export const MIN_LOCAL_PROXY_PORT = 1024;
export const MAX_LOCAL_PROXY_PORT = 65535;
export const DEFAULT_HTTP_PROXY_TIMEOUT_MS = 15_000;
export const MAX_HTTP_PROXY_RESPONSE_BYTES = 10 * 1024 * 1024; // 10 MiB
export const MAX_HTTP_PROXY_REQUEST_BYTES = 10 * 1024 * 1024; // 10 MiB
const MAX_PATH_AND_QUERY_LENGTH = 8192;

const ALLOWED_METHODS = new Set([
  "GET",
  "HEAD",
  "POST",
  "PUT",
  "PATCH",
  "DELETE",
  "OPTIONS",
]);

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "proxy-connection",
]);

const FORBIDDEN_REQUEST_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  "host",
  "content-length",
  "authorization",
]);

const NOUS_AUTH_COOKIES = new Set(["nous_session", "nous_node_proxy"]);

export type LocalHttpProxyErrorCode =
  | "INVALID_PARAMS"
  | "INVALID_PORT"
  | "FORBIDDEN_HOST"
  | "INVALID_METHOD"
  | "INVALID_PATH"
  | "INVALID_HEADER"
  | "REQUEST_TOO_LARGE"
  | "RESPONSE_TOO_LARGE"
  | "PROXY_TIMEOUT"
  | "PROXY_UPSTREAM_ERROR";

export class LocalHttpProxyError extends Error {
  public readonly code: LocalHttpProxyErrorCode;

  constructor(code: LocalHttpProxyErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = "LocalHttpProxyError";
    this.code = code;
  }
}

export interface NodeHttpProxyParams {
  port: number;
  method: string;
  pathAndQuery: string;
  headers?: Record<string, string>;
  bodyBase64?: string;
}

export interface NodeHttpProxyResult {
  status: number;
  headers: Record<string, string | string[]>;
  bodyBase64: string;
}

export interface ExecuteLocalHttpProxyOptions {
  timeoutMs?: number;
  maxResponseBytes?: number;
  maxRequestBytes?: number;
}

function stripNousAuthCookies(rawCookieHeader: string): string | null {
  const kept: string[] = [];
  for (const part of rawCookieHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eqIdx = trimmed.indexOf("=");
    const key = (eqIdx > 0 ? trimmed.slice(0, eqIdx) : trimmed).trim().toLowerCase();
    if (NOUS_AUTH_COOKIES.has(key)) continue;
    kept.push(trimmed);
  }
  return kept.length > 0 ? kept.join("; ") : null;
}

function collectConnectionHeaderTokens(headers: Record<string, string | string[] | undefined>): Set<string> {
  const tokens = new Set<string>();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== "connection" || !v) continue;
    const values = Array.isArray(v) ? v : [v];
    for (const raw of values) {
      for (const token of raw.split(",")) {
        const clean = token.trim().toLowerCase();
        if (clean) tokens.add(clean);
      }
    }
  }
  return tokens;
}

export function validateLocalHttpProxyParams(
  rawParams: unknown,
  maxRequestBytes = MAX_HTTP_PROXY_REQUEST_BYTES,
): {
  port: number;
  method: string;
  pathAndQuery: string;
  headers: Record<string, string>;
  bodyBuffer: Buffer | null;
} {
  if (!rawParams || typeof rawParams !== "object" || Array.isArray(rawParams)) {
    throw new LocalHttpProxyError("INVALID_PARAMS", "Expected an object for node.http_proxy params");
  }
  const obj = rawParams as Record<string, unknown>;

  // Strictly forbid any caller-supplied host/url override (always pinned to 127.0.0.1)
  for (const forbiddenKey of ["host", "hostname", "ip", "url", "target", "origin"]) {
    if (obj[forbiddenKey] !== undefined && obj[forbiddenKey] !== null && obj[forbiddenKey] !== "") {
      throw new LocalHttpProxyError(
        "FORBIDDEN_HOST",
        `Custom "${forbiddenKey}" is forbidden; node.http_proxy only connects to 127.0.0.1`,
      );
    }
  }

  const rawPort = obj.port;
  if (
    typeof rawPort !== "number" ||
    !Number.isInteger(rawPort) ||
    rawPort < MIN_LOCAL_PROXY_PORT ||
    rawPort > MAX_LOCAL_PROXY_PORT
  ) {
    throw new LocalHttpProxyError(
      "INVALID_PORT",
      `Port must be an integer between ${MIN_LOCAL_PROXY_PORT} and ${MAX_LOCAL_PROXY_PORT}`,
    );
  }

  const rawMethod = typeof obj.method === "string" ? obj.method.trim().toUpperCase() : "";
  if (!ALLOWED_METHODS.has(rawMethod)) {
    throw new LocalHttpProxyError(
      "INVALID_METHOD",
      `Unsupported HTTP method "${String(obj.method ?? "")}"`,
    );
  }

  let pathAndQuery =
    obj.pathAndQuery === undefined || obj.pathAndQuery === null || obj.pathAndQuery === ""
      ? "/"
      : typeof obj.pathAndQuery === "string"
        ? obj.pathAndQuery
        : "";
  if (!pathAndQuery) {
    throw new LocalHttpProxyError("INVALID_PATH", "pathAndQuery must be a string");
  }
  if (
    !pathAndQuery.startsWith("/") ||
    pathAndQuery.startsWith("//") ||
    /[\r\n\0]/.test(pathAndQuery) ||
    pathAndQuery.length > MAX_PATH_AND_QUERY_LENGTH
  ) {
    throw new LocalHttpProxyError(
      "INVALID_PATH",
      "pathAndQuery must be a safe single-origin path starting with '/'",
    );
  }
  // Normalize backslashes at the start (e.g. /\evil.com)
  if (pathAndQuery.startsWith("/\\")) {
    throw new LocalHttpProxyError("INVALID_PATH", "pathAndQuery must not start with '/\\\\'");
  }

  const sanitizedHeaders: Record<string, string> = {};
  if (obj.headers !== undefined && obj.headers !== null) {
    if (typeof obj.headers !== "object" || Array.isArray(obj.headers)) {
      throw new LocalHttpProxyError("INVALID_HEADER", "headers must be a key-value object");
    }
    const rawHeaders = obj.headers as Record<string, unknown>;
    const connTokens = collectConnectionHeaderTokens(
      rawHeaders as Record<string, string | string[] | undefined>,
    );
    for (const [key, value] of Object.entries(rawHeaders)) {
      if (typeof value !== "string") continue;
      if (/[\r\n\0]/.test(key) || /[\r\n\0]/.test(value)) {
        throw new LocalHttpProxyError("INVALID_HEADER", `Invalid control character in header "${key}"`);
      }
      const lower = key.trim().toLowerCase();
      if (!lower || FORBIDDEN_REQUEST_HEADERS.has(lower) || connTokens.has(lower)) {
        continue;
      }
      if (lower === "cookie") {
        const cleanedCookie = stripNousAuthCookies(value);
        if (cleanedCookie) {
          sanitizedHeaders[lower] = cleanedCookie;
        }
        continue;
      }
      sanitizedHeaders[lower] = value;
    }
  }
  sanitizedHeaders.host = `127.0.0.1:${rawPort}`;

  let bodyBuffer: Buffer | null = null;
  if (obj.bodyBase64 !== undefined && obj.bodyBase64 !== null && obj.bodyBase64 !== "") {
    if (typeof obj.bodyBase64 !== "string") {
      throw new LocalHttpProxyError("INVALID_PARAMS", "bodyBase64 must be a base64 string");
    }
    // Pre-check base64 length to avoid allocating huge buffers
    const approxBytes = Math.ceil((obj.bodyBase64.length * 3) / 4);
    if (approxBytes > maxRequestBytes + 16) {
      throw new LocalHttpProxyError(
        "REQUEST_TOO_LARGE",
        `Request body exceeds ${maxRequestBytes} bytes limit`,
      );
    }
    bodyBuffer = Buffer.from(obj.bodyBase64, "base64");
    if (bodyBuffer.byteLength > maxRequestBytes) {
      throw new LocalHttpProxyError(
        "REQUEST_TOO_LARGE",
        `Request body exceeds ${maxRequestBytes} bytes limit`,
      );
    }
    if (rawMethod !== "GET" && rawMethod !== "HEAD") {
      sanitizedHeaders["content-length"] = String(bodyBuffer.byteLength);
    } else {
      bodyBuffer = null;
    }
  }

  return {
    port: rawPort,
    method: rawMethod,
    pathAndQuery,
    headers: sanitizedHeaders,
    bodyBuffer,
  };
}

/**
 * Strictly SSRF-hardened loopback HTTP reverse proxy for `node.http_proxy` RPC.
 * - Connects ONLY to `127.0.0.1:<port>` (IPv4 loopback, zero DNS resolution, never follows redirects)
 * - Port strictly validated as integer in `1024..65535`
 * - Enforces response size cap (default 10 MiB) and timeout (default 15s)
 * - Strips hop-by-hop headers and Nous control-plane auth headers/cookies
 */
export async function executeLocalHttpProxy(
  rawParams: unknown,
  opts?: ExecuteLocalHttpProxyOptions,
): Promise<NodeHttpProxyResult> {
  const timeoutMs = Math.max(100, opts?.timeoutMs ?? DEFAULT_HTTP_PROXY_TIMEOUT_MS);
  const maxResponseBytes = Math.max(1, opts?.maxResponseBytes ?? MAX_HTTP_PROXY_RESPONSE_BYTES);
  const maxRequestBytes = Math.max(1, opts?.maxRequestBytes ?? MAX_HTTP_PROXY_REQUEST_BYTES);

  const { port, method, pathAndQuery, headers, bodyBuffer } = validateLocalHttpProxyParams(
    rawParams,
    maxRequestBytes,
  );

  return await new Promise<NodeHttpProxyResult>((resolve, reject) => {
    let settled = false;
    const finishErr = (err: LocalHttpProxyError) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    };
    const finishOk = (result: NodeHttpProxyResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };

    const req = http.request(
      {
        host: "127.0.0.1",
        family: 4,
        port,
        method,
        path: pathAndQuery,
        headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        let totalBytes = 0;

        const connTokens = collectConnectionHeaderTokens(
          res.headers as Record<string, string | string[] | undefined>,
        );
        const outHeaders: Record<string, string | string[]> = {};
        for (const [k, v] of Object.entries(res.headers)) {
          if (v === undefined) continue;
          const lower = k.toLowerCase();
          if (HOP_BY_HOP_HEADERS.has(lower) || connTokens.has(lower) || lower === "content-length") {
            continue;
          }
          outHeaders[lower] = v;
        }

        const declaredLength = Number(res.headers["content-length"]);
        if (Number.isFinite(declaredLength) && declaredLength > maxResponseBytes) {
          res.destroy();
          req.destroy();
          finishErr(
            new LocalHttpProxyError(
              "RESPONSE_TOO_LARGE",
              `Upstream response exceeds ${maxResponseBytes} bytes cap`,
            ),
          );
          return;
        }

        res.on("data", (chunk: Buffer | string) => {
          const buf = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
          totalBytes += buf.byteLength;
          if (totalBytes > maxResponseBytes) {
            res.destroy();
            req.destroy();
            finishErr(
              new LocalHttpProxyError(
                "RESPONSE_TOO_LARGE",
                `Upstream response exceeds ${maxResponseBytes} bytes cap`,
              ),
            );
            return;
          }
          chunks.push(buf);
        });

        res.on("end", () => {
          const body = chunks.length > 0 ? Buffer.concat(chunks, totalBytes) : Buffer.alloc(0);
          finishOk({
            status: res.statusCode ?? 502,
            headers: outHeaders,
            bodyBase64: body.toString("base64"),
          });
        });

        res.on("error", (err) => {
          finishErr(
            new LocalHttpProxyError(
              "PROXY_UPSTREAM_ERROR",
              `Failed reading upstream response from 127.0.0.1:${port}: ${err.message}`,
            ),
          );
        });
      },
    );

    const timer = setTimeout(() => {
      req.destroy();
      finishErr(
        new LocalHttpProxyError(
          "PROXY_TIMEOUT",
          `Upstream request to 127.0.0.1:${port}${pathAndQuery} timed out after ${timeoutMs}ms`,
        ),
      );
    }, timeoutMs);

    req.on("error", (err) => {
      finishErr(
        new LocalHttpProxyError(
          "PROXY_UPSTREAM_ERROR",
          `Unable to connect to 127.0.0.1:${port}: ${err.message}`,
        ),
      );
    });

    if (bodyBuffer && bodyBuffer.byteLength > 0) {
      req.write(bodyBuffer);
    }
    req.end();
  });
}
