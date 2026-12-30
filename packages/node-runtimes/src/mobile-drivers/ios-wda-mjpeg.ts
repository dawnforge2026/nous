import { request as httpRequest, type ClientRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";
import { MobileCuaError } from "../mobile-cua-error.js";
import { assertLoopbackDriverUrl } from "./shared.js";

export const DEFAULT_WDA_MJPEG_PORT_OFFSET = 1000;
export const DEFAULT_WDA_MJPEG_IDLE_TTL_MS = 15_000;
export const DEFAULT_WDA_MJPEG_TIMEOUT_MS = 1_500;
export const DEFAULT_WDA_MJPEG_MAX_FRAME_BYTES = 4 * 1024 * 1024;
export const DEFAULT_WDA_MJPEG_MAX_CACHED_AGE_MS = 120;

const JPEG_SOI = Buffer.from([0xff, 0xd8]);
const JPEG_EOI = Buffer.from([0xff, 0xd9]);
const HEADER_TERMINATOR = Buffer.from("\r\n\r\n", "ascii");
const HEADER_TERMINATOR_LF = Buffer.from("\n\n", "ascii");

/**
 * Derives the default loopback WDA MJPEG stream URL from a WDA HTTP base URL
 * by adding `portOffset` (default `+1000`, e.g., `http://127.0.0.1:8100` -> `http://127.0.0.1:9100`).
 * Strictly enforces loopback-only host validation.
 */
export function deriveWdaMjpegUrl(
  wdaBaseUrl: string,
  portOffset = DEFAULT_WDA_MJPEG_PORT_OFFSET,
): string {
  const parsed = assertLoopbackDriverUrl(wdaBaseUrl);
  const basePort = parsed.port
    ? Number.parseInt(parsed.port, 10)
    : parsed.protocol === "https:"
      ? 443
      : 80;
  const targetPort = basePort + portOffset;
  if (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535) {
    throw new MobileCuaError(
      "DRIVER_UNAVAILABLE",
      `Derived WDA MJPEG port (${targetPort}) out of valid TCP port range`,
    );
  }
  const mjpegUrl = new URL(parsed.toString());
  mjpegUrl.port = String(targetPort);
  mjpegUrl.pathname = "/";
  mjpegUrl.search = "";
  mjpegUrl.hash = "";
  return mjpegUrl.toString().replace(/\/+$/, "");
}

function parseBoundaryFromContentType(contentType?: string): string | null {
  if (!contentType) return null;
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  const raw = (match?.[1] ?? match?.[2] ?? "").trim();
  if (!raw) return null;
  return raw.startsWith("--") ? raw : `--${raw}`;
}

export interface WdaMjpegFrameClientOptions {
  /** Explicit loopback MJPEG stream URL (e.g. `http://127.0.0.1:9100`). */
  mjpegUrl?: string;
  /** WDA HTTP base URL used to derive default MJPEG port `wdaPort + 1000` when `mjpegUrl` is omitted. */
  wdaBaseUrl?: string;
  /** Explicit MJPEG port override when deriving from `wdaBaseUrl`. */
  mjpegPort?: number;
  /** Idle TTL (ms) after which the persistent MJPEG stream auto-disconnects (default 15_000 ms). */
  idleTtlMs?: number;
  /** Default timeout (ms) waiting for a JPEG frame (default 1_500 ms). */
  defaultTimeoutMs?: number;
  /** Maximum single JPEG frame size in bytes (default 4 MiB). */
  maxFrameBytes?: number;
  /** Maximum age (ms) for returning an already-cached frame immediately (default 120 ms). */
  maxCachedFrameAgeMs?: number;
  /** Optional clock override for deterministic tests. */
  now?: () => number;
}

interface FrameWaiter {
  resolve: (frame: Buffer) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

/**
 * Pure-Node loopback-only WDA MJPEG stream client (`:9100` default).
 * Maintains a short-lived streaming HTTP connection to WDA's multipart MJPEG server,
 * extracts complete JPEG frames in 50-150ms (vs 500-1500ms synchronous `GET /screenshot`),
 * and automatically disconnects after `idleTtlMs` of inactivity.
 */
export class WdaMjpegFrameClient {
  public readonly mjpegUrl: string;
  private readonly parsedUrl: URL;
  private readonly idleTtlMs: number;
  private readonly defaultTimeoutMs: number;
  private readonly maxFrameBytes: number;
  private readonly maxCachedFrameAgeMs: number;
  private readonly now: () => number;

  private activeReq: ClientRequest | null = null;
  private activeRes: IncomingMessage | null = null;
  private connected = false;
  private connecting = false;
  private idleTimer: NodeJS.Timeout | null = null;

  private boundary: Buffer | null = null;
  private buffer: Buffer = Buffer.alloc(0);
  private latestFrame: { data: Buffer; receivedAt: number; seq: number } | null = null;
  private frameSeq = 0;
  private readonly waiters = new Set<FrameWaiter>();

  constructor(opts: WdaMjpegFrameClientOptions) {
    let resolvedUrl: string;
    if (opts.mjpegUrl) {
      resolvedUrl = assertLoopbackDriverUrl(opts.mjpegUrl).toString().replace(/\/+$/, "");
    } else if (opts.wdaBaseUrl) {
      if (opts.mjpegPort !== undefined) {
        const parsedBase = assertLoopbackDriverUrl(opts.wdaBaseUrl);
        if (!Number.isInteger(opts.mjpegPort) || opts.mjpegPort < 1 || opts.mjpegPort > 65535) {
          throw new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `Invalid WDA MJPEG port: ${opts.mjpegPort}`,
          );
        }
        const custom = new URL(parsedBase.toString());
        custom.port = String(opts.mjpegPort);
        custom.pathname = "/";
        custom.search = "";
        custom.hash = "";
        resolvedUrl = custom.toString().replace(/\/+$/, "");
      } else {
        resolvedUrl = deriveWdaMjpegUrl(opts.wdaBaseUrl);
      }
    } else {
      throw new MobileCuaError(
        "INSECURE_DRIVER_URL_BLOCKED",
        "WdaMjpegFrameClient requires mjpegUrl or wdaBaseUrl",
      );
    }

    this.parsedUrl = assertLoopbackDriverUrl(resolvedUrl);
    this.mjpegUrl = this.parsedUrl.toString().replace(/\/+$/, "");
    this.idleTtlMs = Math.max(50, opts.idleTtlMs ?? DEFAULT_WDA_MJPEG_IDLE_TTL_MS);
    this.defaultTimeoutMs = Math.max(100, opts.defaultTimeoutMs ?? DEFAULT_WDA_MJPEG_TIMEOUT_MS);
    this.maxFrameBytes = Math.max(64 * 1024, opts.maxFrameBytes ?? DEFAULT_WDA_MJPEG_MAX_FRAME_BYTES);
    this.maxCachedFrameAgeMs = Math.max(
      0,
      opts.maxCachedFrameAgeMs ?? DEFAULT_WDA_MJPEG_MAX_CACHED_AGE_MS,
    );
    this.now = opts.now ?? (() => Date.now());
  }

  public isConnected(): boolean {
    return this.connected || this.connecting;
  }

  public getLatestCachedFrame(): { data: Buffer; receivedAt: number; seq: number } | null {
    return this.latestFrame;
  }

  private resetIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      this.disconnect();
    }, this.idleTtlMs);
    this.idleTimer.unref?.();
  }

  private rejectAllWaiters(err: Error): void {
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.cleanup();
      waiter.reject(err);
    }
  }

  private emitFrame(frame: Buffer): void {
    if (frame.byteLength < 4 || frame[0] !== 0xff || frame[1] !== 0xd8) {
      return;
    }
    if (frame.byteLength > this.maxFrameBytes) {
      return;
    }
    this.frameSeq += 1;
    this.latestFrame = {
      data: frame,
      receivedAt: this.now(),
      seq: this.frameSeq,
    };
    for (const waiter of [...this.waiters]) {
      this.waiters.delete(waiter);
      waiter.cleanup();
      waiter.resolve(frame);
    }
  }

  private processStreamBuffer(): void {
    const maxBufferBytes = this.maxFrameBytes * 2;
    if (this.buffer.byteLength > maxBufferBytes) {
      // Drop oldest prefix to stay bounded on corrupt/runaway streams
      this.buffer = this.buffer.subarray(this.buffer.byteLength - this.maxFrameBytes);
    }

    while (this.buffer.byteLength > 0) {
      // 1. If we know the multipart boundary, parse structured part headers + Content-Length / next boundary
      if (this.boundary) {
        const boundaryIdx = this.buffer.indexOf(this.boundary);
        if (boundaryIdx < 0) {
          // Keep tail in case boundary spans chunks
          if (this.buffer.byteLength > this.boundary.byteLength) {
            // Check if raw JPEG fallback is possible if server omitted boundary
            break;
          }
          break;
        }
        if (boundaryIdx > 0) {
          this.buffer = this.buffer.subarray(boundaryIdx);
        }

        let headerEndIdx = this.buffer.indexOf(HEADER_TERMINATOR, this.boundary.byteLength);
        let sepLen = 4;
        if (headerEndIdx < 0) {
          headerEndIdx = this.buffer.indexOf(HEADER_TERMINATOR_LF, this.boundary.byteLength);
          sepLen = 2;
        }
        if (headerEndIdx < 0) {
          break; // Wait for full part headers
        }

        const headerText = this.buffer
          .subarray(this.boundary.byteLength, headerEndIdx)
          .toString("ascii");
        const bodyStart = headerEndIdx + sepLen;
        const contentLenMatch = /content-length\s*:\s*(\d+)/i.exec(headerText);
        if (contentLenMatch?.[1]) {
          const contentLen = Number.parseInt(contentLenMatch[1], 10);
          if (Number.isFinite(contentLen) && contentLen > 0 && contentLen <= this.maxFrameBytes) {
            if (this.buffer.byteLength < bodyStart + contentLen) {
              break; // Wait for complete JPEG body
            }
            const frame = Buffer.from(this.buffer.subarray(bodyStart, bodyStart + contentLen));
            this.buffer = this.buffer.subarray(bodyStart + contentLen);
            this.emitFrame(frame);
            continue;
          }
        }

        // No Content-Length header: locate next boundary or JPEG EOI
        const nextBoundaryIdx = this.buffer.indexOf(this.boundary, bodyStart);
        if (nextBoundaryIdx >= 0) {
          let bodyEnd = nextBoundaryIdx;
          if (bodyEnd >= 2 && this.buffer[bodyEnd - 2] === 0x0d && this.buffer[bodyEnd - 1] === 0x0a) {
            bodyEnd -= 2;
          } else if (bodyEnd >= 1 && this.buffer[bodyEnd - 1] === 0x0a) {
            bodyEnd -= 1;
          }
          const partBody = this.buffer.subarray(bodyStart, bodyEnd);
          this.buffer = this.buffer.subarray(nextBoundaryIdx);
          const soi = partBody.indexOf(JPEG_SOI);
          const eoi = soi >= 0 ? partBody.lastIndexOf(JPEG_EOI) : -1;
          if (soi >= 0 && eoi > soi) {
            this.emitFrame(Buffer.from(partBody.subarray(soi, eoi + 2)));
          }
          continue;
        }

        // Still streaming the current part without Content-Length: check if a full SOI..EOI arrived
        const soi = this.buffer.indexOf(JPEG_SOI, bodyStart);
        if (soi >= 0) {
          const eoi = this.buffer.indexOf(JPEG_EOI, soi + 2);
          if (eoi > soi) {
            const frame = Buffer.from(this.buffer.subarray(soi, eoi + 2));
            this.buffer = this.buffer.subarray(eoi + 2);
            this.emitFrame(frame);
            continue;
          }
        }
        break;
      }

      // 2. Fallback raw JPEG SOI..EOI framing when Content-Type has no boundary parameter
      const soi = this.buffer.indexOf(JPEG_SOI);
      if (soi < 0) {
        this.buffer = Buffer.alloc(0);
        break;
      }
      if (soi > 0) {
        this.buffer = this.buffer.subarray(soi);
      }
      const eoi = this.buffer.indexOf(JPEG_EOI, 2);
      if (eoi < 0) {
        break;
      }
      const frame = Buffer.from(this.buffer.subarray(0, eoi + 2));
      this.buffer = this.buffer.subarray(eoi + 2);
      this.emitFrame(frame);
    }
  }

  private ensureStreamConnected(): void {
    if (this.connected || this.connecting) return;
    this.connecting = true;
    this.buffer = Buffer.alloc(0);
    this.boundary = null;

    const reqFn = this.parsedUrl.protocol === "https:" ? httpsRequest : httpRequest;
    const req = reqFn(
      this.parsedUrl,
      {
        method: "GET",
        headers: {
          accept: "multipart/x-mixed-replace, image/jpeg, */*",
          connection: "keep-alive",
        },
      },
      (res) => {
        if (this.activeReq !== req) {
          res.resume();
          return;
        }
        const status = res.statusCode ?? 0;
        if (status < 200 || status >= 300) {
          res.resume();
          this.handleStreamFailure(
            new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `WDA MJPEG stream returned HTTP ${status} (${this.mjpegUrl})`,
            ),
          );
          return;
        }

        this.activeRes = res;
        this.connecting = false;
        this.connected = true;

        const parsedBoundary = parseBoundaryFromContentType(res.headers["content-type"]);
        this.boundary = parsedBoundary ? Buffer.from(parsedBoundary, "ascii") : null;

        res.on("data", (chunk: Buffer) => {
          if (this.activeRes !== res) return;
          this.buffer = this.buffer.byteLength === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
          this.processStreamBuffer();
        });
        res.on("end", () => {
          if (this.activeRes !== res) return;
          this.handleStreamFailure(
            new MobileCuaError("DRIVER_UNAVAILABLE", `WDA MJPEG stream closed (${this.mjpegUrl})`),
          );
        });
        res.on("close", () => {
          if (this.activeRes !== res) return;
          this.handleStreamFailure(
            new MobileCuaError("DRIVER_UNAVAILABLE", `WDA MJPEG stream closed (${this.mjpegUrl})`),
          );
        });
        res.on("error", (err) => {
          if (this.activeRes !== res) return;
          this.handleStreamFailure(
            new MobileCuaError(
              "DRIVER_UNAVAILABLE",
              `WDA MJPEG stream error (${this.mjpegUrl}): ${err.message}`,
            ),
          );
        });
      },
    );

    this.activeReq = req;
    req.on("error", (err) => {
      if (this.activeReq !== req) return;
      this.handleStreamFailure(
        new MobileCuaError(
          "DRIVER_UNAVAILABLE",
          `Unable to connect to WDA MJPEG stream (${this.mjpegUrl}): ${err.message}`,
        ),
      );
    });
    req.end();
  }

  private handleStreamFailure(err: Error): void {
    this.cleanupConnectionOnly();
    this.rejectAllWaiters(err);
  }

  private cleanupConnectionOnly(): void {
    this.connected = false;
    this.connecting = false;
    this.buffer = Buffer.alloc(0);
    this.boundary = null;

    const res = this.activeRes;
    this.activeRes = null;
    if (res) {
      res.removeAllListeners();
      res.on("error", () => undefined);
      res.destroy();
    }

    const req = this.activeReq;
    this.activeReq = null;
    if (req) {
      req.removeAllListeners();
      req.on("error", () => undefined);
      req.destroy();
    }
  }

  /**
   * Disconnects the active MJPEG HTTP stream and clears cached frame state.
   */
  public disconnect(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.latestFrame = null;
    this.cleanupConnectionOnly();
    this.rejectAllWaiters(
      new MobileCuaError("DRIVER_UNAVAILABLE", "WDA MJPEG stream disconnected"),
    );
  }

  public close(): void {
    this.disconnect();
  }

  /**
   * Grabs the latest JPEG frame from the WDA MJPEG stream (returning immediately if a fresh
   * frame within `maxAgeMs` is cached while connected, otherwise awaiting the next frame).
   */
  public async getLatestFrame(opts?: {
    timeoutMs?: number;
    maxAgeMs?: number;
    signal?: AbortSignal;
  }): Promise<Buffer> {
    if (opts?.signal?.aborted) {
      throw new MobileCuaError("DRIVER_UNAVAILABLE", "WDA MJPEG frame request aborted");
    }

    this.resetIdleTimer();

    const maxAgeMs = opts?.maxAgeMs ?? this.maxCachedFrameAgeMs;
    if (
      this.connected &&
      this.latestFrame &&
      maxAgeMs > 0 &&
      this.now() - this.latestFrame.receivedAt <= maxAgeMs
    ) {
      return this.latestFrame.data;
    }

    const timeoutMs = Math.max(50, opts?.timeoutMs ?? this.defaultTimeoutMs);
    return new Promise<Buffer>((resolveFrame, rejectFrame) => {
      const cleanup = () => {
        clearTimeout(timer);
        opts?.signal?.removeEventListener("abort", onAbort);
      };
      const waiter: FrameWaiter = {
        resolve: resolveFrame,
        reject: rejectFrame,
        cleanup,
      };
      const onAbort = () => {
        if (!this.waiters.delete(waiter)) return;
        cleanup();
        rejectFrame(new MobileCuaError("DRIVER_UNAVAILABLE", "WDA MJPEG frame request aborted"));
      };
      const timer = setTimeout(() => {
        if (!this.waiters.delete(waiter)) return;
        cleanup();
        rejectFrame(
          new MobileCuaError(
            "DRIVER_UNAVAILABLE",
            `Timed out after ${timeoutMs}ms waiting for WDA MJPEG frame (${this.mjpegUrl})`,
          ),
        );
      }, timeoutMs);
      timer.unref?.();

      this.waiters.add(waiter);
      opts?.signal?.addEventListener("abort", onAbort, { once: true });
      this.ensureStreamConnected();
    });
  }
}
