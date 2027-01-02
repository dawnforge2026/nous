import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import type { Hono } from "hono";
import { PAIRING_TUNNEL_ALLOWED_PATH } from "@nous/cloud-relay";
import {
  RELAY_TUNNEL_ACCEPT_ENCODING_HEADER,
  RelayTunnelBlobChunkPayloadSchema,
  RelayTunnelBlobDonePayloadSchema,
  RelayTunnelBlobInitPayloadSchema,
  RelayTunnelHttpCancelPayloadSchema,
  RelayTunnelHttpReqPayloadSchema,
  RelayTunnelWsClosePayloadSchema,
  RelayTunnelWsFramePayloadSchema,
  RelayTunnelWsOpenPayloadSchema,
  type BrowserStreamMode,
  type ClientDeviceScope,
  type CloudPortEnvelope,
  type PairingTunnelReplyFn,
  type RelayTunnelBodyEncoding,
} from "@nous/protocol";
import type { HubContext } from "../context.js";

export const RELAY_TUNNEL_HTTP_CHUNK_BYTES = 256 * 1024; // 256 KiB
export const RELAY_TUNNEL_HTTP_BACKPRESSURE_BYTES = 1 * 1024 * 1024; // 1 MiB
export const RELAY_TUNNEL_HTTP_MAX_RESPONSE_BYTES = 16 * 1024 * 1024; // 16 MiB
export const RELAY_TUNNEL_HTTP_MAX_CONCURRENT_CHUNKED_PER_PEER = 1;
export const RELAY_TUNNEL_HTTP_CHUNK_YIELD_MS = 10;
export const RELAY_TUNNEL_BACKPRESSURE_COOLDOWN_MS = 500;
export const RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES = 1024; // 1 KiB
export const RELAY_TUNNEL_HTTP_GZIP_LEVEL = 6;

/**
 * Checks whether the remote tunnel peer advertised gzip decoding via
 * `x-nous-tunnel-accept-encoding` (case-insensitive header name & token match).
 */
export function acceptsRelayTunnelGzip(rawHeaders?: Record<string, string>): boolean {
  if (!rawHeaders) return false;
  for (const [key, value] of Object.entries(rawHeaders)) {
    if (key.toLowerCase() !== RELAY_TUNNEL_ACCEPT_ENCODING_HEADER) continue;
    for (const rawToken of value.split(",")) {
      const parts = rawToken.split(";");
      const encoding = parts[0]?.trim().toLowerCase();
      if (encoding !== "gzip") continue;
      let rejectedByQuality = false;
      for (let i = 1; i < parts.length; i += 1) {
        const param = parts[i]?.trim().toLowerCase() ?? "";
        if (param.startsWith("q=")) {
          const q = Number(param.slice(2).trim());
          if (Number.isFinite(q) && q <= 0) {
            rejectedByQuality = true;
          }
        }
      }
      if (!rejectedByQuality) return true;
    }
  }
  return false;
}

/**
 * Allowlist of text/JSON/script/SVG content types eligible for inner tunnel gzip compression.
 * Already-compressed media/archives (PNG, JPEG, WebP, GIF, video, audio, gzip, zip, PDF, octet-stream)
 * and missing content-types are strictly excluded.
 */
export function isCompressibleRelayTunnelContentType(
  contentType: string | null | undefined,
): boolean {
  if (!contentType) return false;
  const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  if (!mime) return false;
  if (mime.startsWith("text/")) return true;
  if (
    mime === "application/json" ||
    mime === "application/javascript" ||
    mime === "application/xml" ||
    mime === "image/svg+xml" ||
    mime === "application/x-ndjson"
  ) {
    return true;
  }
  return mime.endsWith("+json") || mime.endsWith("+xml");
}
export const MAX_VIRTUAL_WS_PER_PEER = 12;
export const MAX_PENDING_BLOBS_PER_PEER = 4;
export const MAX_PENDING_BLOBS_TOTAL_BYTES = 128 * 1024 * 1024; // 128 MiB
export const PENDING_BLOB_TTL_MS = 5 * 60_000;
export const PENDING_BLOB_SWEEP_INTERVAL_MS = 60_000;
export const INTERNAL_RELAY_SECRET_HEADER = "x-nous-internal-relay-secret";
export const INTERNAL_RELAY_PEER_HEADER = "x-nous-internal-relay-peer";
export const INTERNAL_RELAY_DEVICE_HEADER = "x-nous-internal-relay-device";
export const INTERNAL_RELAY_PAIRING_FINGERPRINT_HEADER = "x-nous-internal-relay-pairing-fp";

interface ActiveVirtualWsEntry {
  peerId: string;
  channelId: string;
  openedAt: number;
  handleInboundText: (raw: string) => void;
  detach: () => void;
  closeRemote: (code?: number, reason?: string) => void;
}

interface PendingBlobUploadState {
  peerId: string;
  uploadId: string;
  mimeType: string;
  totalBytes: number;
  expectedSha256: string;
  sessionId?: string;
  chunks: Map<number, Buffer>;
  receivedBytes: number;
  createdAt: number;
}

interface ActiveHttpRequestState {
  peerId: string;
  reqId: string;
  cancelled: boolean;
  cancelReason?: string;
  streamingChunks: boolean;
  abortController: AbortController;
  responseReader?: ReadableStreamDefaultReader<Uint8Array>;
  wakeWaiters: Set<() => void>;
}

interface PeerChunkedGate {
  active: number;
  queue: Array<{
    entry: ActiveHttpRequestState;
    resolve: (acquired: boolean) => void;
    onWake: () => void;
  }>;
}

/**
 * Hub-side E2EE Business Tunnel Multiplexer:
 * Bridges `cloudPort.onPeerMessage(...)` directly into Hub's in-memory Hono app, `UiSocketHub`,
 * and `ArtifactStore` without ever exposing static `NOUS_API_TOKEN` over the relay wire.
 *
 * Supported envelope types:
 * - `http_req` -> `http_res` / `http_res_chunk` (chunked > 256 KiB)
 * - `http_cancel` (cooperative cancellation of in-flight HTTP response/chunk streams)
 * - `ws_open` / `ws_frame` / `ws_close` (virtual `/ws/ui` bridged into `UiSocketHub`)
 * - `blob_init` / `blob_chunk` / `blob_done` -> `blob_ack` / `blob_result` / `blob_error`
 * - `tunnel_ping` -> `tunnel_pong`
 */
export interface RelayTunnelServiceOptions {
  /** Maximum buffered proxied HTTP response body size in bytes (default 16 MiB). */
  maxHttpResponseBytes?: number;
  /** Maximum concurrent chunked (>256 KiB) HTTP transfers per peer (default 1). */
  maxConcurrentChunkedPerPeer?: number;
  /** Inter-chunk pacing delay in ms to prevent control-plane starvation (default 10ms; 0 uses setImmediate). */
  chunkYieldMs?: number;
  /** Local WebSocket bufferedAmount high-water mark in bytes before pausing chunk loops (default 1 MiB). */
  backpressureBytes?: number;
  /** Cooldown delay in ms applied to a peer after receiving relay TARGET_BACKPRESSURE feedback (default 500ms). */
  backpressureCooldownMs?: number;
}

export class RelayTunnelService {
  private readonly virtualWsByKey = new Map<string, ActiveVirtualWsEntry>();
  private readonly pendingBlobsByKey = new Map<string, PendingBlobUploadState>();
  private readonly activeHttpByKey = new Map<string, ActiveHttpRequestState>();
  private readonly peerChunkedGates = new Map<string, PeerChunkedGate>();
  private readonly peerBackpressureUntil = new Map<string, number>();
  private readonly maxHttpResponseBytes: number;
  private readonly maxConcurrentChunkedPerPeer: number;
  private readonly chunkYieldMs: number;
  private readonly backpressureBytes: number;
  private readonly backpressureCooldownMs: number;
  private unsubscribeCloudPort: (() => void) | null = null;
  private unsubscribePeerReset: (() => void) | null = null;
  private unsubscribePeerUndeliverable: (() => void) | null = null;
  private unsubscribePairingMessage: (() => void) | null = null;
  private blobSweepTimer: NodeJS.Timeout | null = null;

  constructor(
    private readonly ctx: HubContext,
    private readonly getApp: () => Hono,
    private readonly internalRelaySecret: string,
    opts?: RelayTunnelServiceOptions,
  ) {
    this.maxHttpResponseBytes = Math.max(
      1,
      Math.trunc(opts?.maxHttpResponseBytes ?? RELAY_TUNNEL_HTTP_MAX_RESPONSE_BYTES),
    );
    this.maxConcurrentChunkedPerPeer = Math.max(
      1,
      Math.trunc(
        opts?.maxConcurrentChunkedPerPeer ?? RELAY_TUNNEL_HTTP_MAX_CONCURRENT_CHUNKED_PER_PEER,
      ),
    );
    this.chunkYieldMs = Math.max(
      0,
      Math.trunc(opts?.chunkYieldMs ?? RELAY_TUNNEL_HTTP_CHUNK_YIELD_MS),
    );
    this.backpressureBytes = Math.max(
      1024,
      Math.trunc(opts?.backpressureBytes ?? RELAY_TUNNEL_HTTP_BACKPRESSURE_BYTES),
    );
    this.backpressureCooldownMs = Math.max(
      0,
      Math.trunc(opts?.backpressureCooldownMs ?? RELAY_TUNNEL_BACKPRESSURE_COOLDOWN_MS),
    );
  }

  public start(): void {
    if (this.unsubscribeCloudPort) return;
    this.unsubscribeCloudPort = this.ctx.cloudPort.onPeerMessage((peerId, envelope) => {
      void this.handlePeerEnvelope(peerId, envelope).catch((err) => {
        console.error("[nous hub] RelayTunnelService envelope error:", err);
      });
    });
    this.unsubscribePeerReset = this.ctx.cloudPort.onPeerTunnelReset((peerId, reason) => {
      if (peerId === "*") {
        this.purgeAllPeerChannels(reason);
      } else {
        this.purgePeerChannelsLocal(peerId, reason);
      }
    });
    if (typeof this.ctx.cloudPort.onPeerUndeliverable === "function") {
      this.unsubscribePeerUndeliverable = this.ctx.cloudPort.onPeerUndeliverable(
        (peerId, reason) => {
          this.handlePeerUndeliverable(peerId, reason);
        },
      );
    }
    if (this.ctx.cloudPortAllowed && typeof this.ctx.cloudPort.onPairingMessage === "function") {
      this.unsubscribePairingMessage = this.ctx.cloudPort.onPairingMessage(
        (fingerprint, envelope, reply) =>
          this.handlePairingEnvelope(fingerprint, envelope, reply).catch((err) => {
            console.error(
              "[nous hub] RelayTunnelService pairing envelope error:",
              err instanceof Error ? err.message : "unknown_error",
            );
          }),
      );
    }
    this.blobSweepTimer = setInterval(() => {
      this.sweepAbandonedBlobs();
    }, PENDING_BLOB_SWEEP_INTERVAL_MS);
    this.blobSweepTimer.unref?.();
  }

  public sweepAbandonedBlobs(now = Date.now()): number {
    let evicted = 0;
    for (const [key, upload] of [...this.pendingBlobsByKey.entries()]) {
      if (now - upload.createdAt > PENDING_BLOB_TTL_MS) {
        this.pendingBlobsByKey.delete(key);
        evicted += 1;
      }
    }
    return evicted;
  }

  private cancelHttpRequestState(entry: ActiveHttpRequestState, reason: string): void {
    if (entry.cancelled) return;
    entry.cancelled = true;
    entry.cancelReason = reason;
    try {
      entry.abortController.abort(new Error(reason));
    } catch {
      // ignore
    }
    if (entry.responseReader) {
      void entry.responseReader.cancel().catch(() => undefined);
    }
    for (const wake of [...entry.wakeWaiters]) {
      try {
        wake();
      } catch {
        // ignore
      }
    }
    entry.wakeWaiters.clear();
  }

  private handlePeerUndeliverable(peerId: string, reason: string): void {
    if (reason === "TARGET_BACKPRESSURE") {
      if (this.backpressureCooldownMs > 0) {
        this.peerBackpressureUntil.set(peerId, Date.now() + this.backpressureCooldownMs);
      }
      for (const entry of [...this.activeHttpByKey.values()]) {
        if (entry.peerId !== peerId || !entry.streamingChunks || entry.cancelled) continue;
        this.cancelHttpRequestState(entry, "TARGET_BACKPRESSURE");
        if (entry.reqId) {
          void this.ctx.cloudPort.sendToPeer(peerId, {
            type: "http_cancel",
            id: entry.reqId,
            payload: { reason: "TARGET_BACKPRESSURE" },
            timestamp: Date.now(),
          });
        }
      }
      return;
    }

    if (reason === "TARGET_OFFLINE") {
      for (const entry of [...this.activeHttpByKey.values()]) {
        if (entry.peerId === peerId) {
          this.cancelHttpRequestState(entry, "TARGET_OFFLINE");
        }
      }
    }
  }

  private purgePeerChannelsLocal(peerId: string, reason = "PEER_RESET"): void {
    for (const [key, entry] of [...this.virtualWsByKey.entries()]) {
      if (entry.peerId === peerId) {
        this.virtualWsByKey.delete(key);
        entry.detach();
      }
    }
    for (const [key, upload] of [...this.pendingBlobsByKey.entries()]) {
      if (upload.peerId === peerId) {
        this.pendingBlobsByKey.delete(key);
      }
    }
    for (const [key, reqState] of [...this.activeHttpByKey.entries()]) {
      if (reqState.peerId === peerId) {
        this.activeHttpByKey.delete(key);
        this.cancelHttpRequestState(reqState, reason);
      }
    }
    this.peerBackpressureUntil.delete(peerId);
  }

  private purgeAllPeerChannels(reason: string): void {
    for (const [key, entry] of [...this.virtualWsByKey.entries()]) {
      this.virtualWsByKey.delete(key);
      entry.detach();
    }
    this.pendingBlobsByKey.clear();
    for (const [key, reqState] of [...this.activeHttpByKey.entries()]) {
      this.activeHttpByKey.delete(key);
      this.cancelHttpRequestState(reqState, reason);
    }
    this.peerBackpressureUntil.clear();
  }

  public disconnectPeerChannels(peerId: string, reason = "PEER_REVOKED"): void {
    this.ctx.uiSockets.disconnectPeer(peerId, 4001, reason);
    this.ctx.browserStream?.disconnectPeer(peerId, 4001, reason);
    this.purgePeerChannelsLocal(peerId, reason);
  }

  public dispose(): void {
    if (this.blobSweepTimer) {
      clearInterval(this.blobSweepTimer);
      this.blobSweepTimer = null;
    }
    if (this.unsubscribePairingMessage) {
      this.unsubscribePairingMessage();
      this.unsubscribePairingMessage = null;
    }
    if (this.unsubscribePeerUndeliverable) {
      this.unsubscribePeerUndeliverable();
      this.unsubscribePeerUndeliverable = null;
    }
    if (this.unsubscribePeerReset) {
      this.unsubscribePeerReset();
      this.unsubscribePeerReset = null;
    }
    if (this.unsubscribeCloudPort) {
      this.unsubscribeCloudPort();
      this.unsubscribeCloudPort = null;
    }
    for (const entry of this.virtualWsByKey.values()) {
      entry.detach();
    }
    this.virtualWsByKey.clear();
    this.pendingBlobsByKey.clear();
    for (const reqState of [...this.activeHttpByKey.values()]) {
      this.cancelHttpRequestState(reqState, "SERVICE_DISPOSED");
    }
    this.activeHttpByKey.clear();
    this.peerChunkedGates.clear();
    this.peerBackpressureUntil.clear();
  }

  private resolveActivePeerAndDevice(peerId: string): {
    peerId: string;
    fingerprint: string;
    deviceId?: string;
    scopes: ClientDeviceScope[];
  } | null {
    const peer = this.ctx.orchestrator.getRelayPeer(peerId);
    if (!peer || peer.status !== "active") {
      return null;
    }
    const device = this.ctx.orchestrator.getClientDeviceByFingerprint(peer.fingerprint);
    if (device && device.status !== "active") {
      return null;
    }
    const scopes: ClientDeviceScope[] = device
      ? device.scopes
      : peer.scopes && peer.scopes.length > 0
        ? peer.scopes
        : ["full"];
    return {
      peerId: peer.peerId,
      fingerprint: peer.fingerprint,
      ...(device ? { deviceId: device.deviceId } : {}),
      scopes,
    };
  }

  private async handlePairingEnvelope(
    fingerprint: string,
    envelope: CloudPortEnvelope,
    reply: PairingTunnelReplyFn,
  ): Promise<void> {
    const reqId = envelope.id ?? "";
    // Defense-in-depth: strictly allow only POST /api/v1/devices/pair on allowed Hubs
    if (!this.ctx.cloudPortAllowed || envelope.type !== "http_req") {
      await reply({
        type: "http_res",
        id: reqId,
        payload: {
          status: 403,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(
            JSON.stringify({
              error: "PAIRING_ROUTE_FORBIDDEN",
              message: `Ephemeral pairing tunnel only permits POST ${PAIRING_TUNNEL_ALLOWED_PATH}`,
            }),
            "utf8",
          ).toString("base64"),
          chunked: false,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const parsed = RelayTunnelHttpReqPayloadSchema.safeParse(envelope.payload);
    if (
      !parsed.success ||
      parsed.data.method !== "POST" ||
      parsed.data.path !== PAIRING_TUNNEL_ALLOWED_PATH
    ) {
      await reply({
        type: "http_res",
        id: reqId,
        payload: {
          status: 403,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(
            JSON.stringify({
              error: "PAIRING_ROUTE_FORBIDDEN",
              message: `Ephemeral pairing tunnel only permits POST ${PAIRING_TUNNEL_ALLOWED_PATH}`,
            }),
            "utf8",
          ).toString("base64"),
          chunked: false,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const { headers: rawHeaders, bodyB64 } = parsed.data;
    const clientAcceptsGzip = acceptsRelayTunnelGzip(rawHeaders);
    const reqHeaders = new Headers();
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        const lower = k.toLowerCase();
        // Strip internal, auth, proxy, and hop-by-hop headers before dispatching to pre-auth pair route
        if (
          lower.startsWith("x-nous-internal-") ||
          lower === RELAY_TUNNEL_ACCEPT_ENCODING_HEADER ||
          lower === "authorization" ||
          lower === "cookie" ||
          lower === "x-forwarded-for" ||
          lower === "host" ||
          lower === "connection" ||
          lower === "content-length"
        ) {
          continue;
        }
        reqHeaders.set(k, v);
      }
    }
    // Pass trusted pairing fingerprint for rate-limiting & key binding WITHOUT granting paired peer auth
    reqHeaders.set(INTERNAL_RELAY_SECRET_HEADER, this.internalRelaySecret);
    reqHeaders.set(INTERNAL_RELAY_PAIRING_FINGERPRINT_HEADER, fingerprint);

    const hasBody = typeof bodyB64 === "string" && bodyB64.length > 0;
    const request = new Request(`http://127.0.0.1${PAIRING_TUNNEL_ALLOWED_PATH}`, {
      method: "POST",
      headers: reqHeaders,
      ...(hasBody ? { body: new Uint8Array(Buffer.from(bodyB64, "base64")) } : {}),
    });

    const response = await this.getApp().request(request);
    const bodyRead = await this.readResponseBodyWithLimit(response, "POST");
    if (!bodyRead.ok) {
      const errBody = Buffer.from(
        JSON.stringify({
          error: "RELAY_RESPONSE_TOO_LARGE",
          message: "Pairing response exceeded tunnel limit",
        }),
        "utf8",
      );
      await reply({
        type: "http_res",
        id: reqId,
        payload: {
          status: 502,
          headers: { "content-type": "application/json" },
          bodyB64: errBody.toString("base64"),
          chunked: false,
          totalBytes: errBody.byteLength,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const resBuf = bodyRead.buffer;
    const resHeaders: Record<string, string> = {};
    response.headers.forEach((v, k) => {
      resHeaders[k] = v;
    });

    let wireBuf = resBuf;
    let bodyEncoding: RelayTunnelBodyEncoding | undefined;
    const existingContentEncoding = response.headers.get("content-encoding")?.trim();
    if (
      clientAcceptsGzip &&
      resBuf.byteLength > RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES &&
      !existingContentEncoding &&
      isCompressibleRelayTunnelContentType(response.headers.get("content-type"))
    ) {
      const compressed = gzipSync(resBuf, { level: RELAY_TUNNEL_HTTP_GZIP_LEVEL });
      if (compressed.byteLength < Math.floor(resBuf.byteLength * 0.9)) {
        wireBuf = compressed;
        bodyEncoding = "gzip";
      }
    }

    await reply({
      type: "http_res",
      id: reqId,
      payload: {
        status: response.status,
        headers: resHeaders,
        bodyB64: wireBuf.toString("base64"),
        ...(bodyEncoding ? { bodyEncoding } : {}),
        chunked: false,
        totalBytes: wireBuf.byteLength,
      },
      timestamp: Date.now(),
    });
  }

  private async handlePeerEnvelope(peerId: string, envelope: CloudPortEnvelope): Promise<void> {
    const identity = this.resolveActivePeerAndDevice(peerId);
    if (!identity) {
      this.disconnectPeerChannels(peerId, "PEER_REVOKED");
      this.ctx.cloudPort.disconnectPeer(peerId, "PEER_REVOKED");
      return;
    }

    // Any authenticated E2EE frame from this peer (especially 25s `tunnel_ping` keepalives)
    // proves tunnel liveness and refreshes virtual `/ws/ui` idle timestamps.
    this.ctx.uiSockets.touchPeerVirtualClients(peerId);

    switch (envelope.type) {
      case "tunnel_ping":
        await this.ctx.cloudPort.sendToPeer(peerId, {
          type: "tunnel_pong",
          ...(envelope.id ? { id: envelope.id } : {}),
          payload: {
            timestamp: Date.now(),
            echo: envelope.payload ?? null,
          },
          timestamp: Date.now(),
        });
        return;

      case "http_req":
        await this.handleHttpRequest(identity, envelope);
        return;

      case "http_cancel":
        this.handleHttpCancel(identity, envelope);
        return;

      case "ws_open":
        await this.handleVirtualWsOpen(identity, envelope);
        return;

      case "ws_frame":
        this.handleVirtualWsFrame(identity, envelope);
        return;

      case "ws_close":
        this.handleVirtualWsClose(identity, envelope);
        return;

      case "blob_init":
        await this.handleBlobInit(identity, envelope);
        return;

      case "blob_chunk":
        await this.handleBlobChunk(identity, envelope);
        return;

      case "blob_done":
        await this.handleBlobDone(identity, envelope);
        return;

      default:
        // Ignore custom/application envelopes handled by other listeners
        return;
    }
  }

  private handleHttpCancel(
    identity: { peerId: string; fingerprint: string; deviceId?: string },
    envelope: CloudPortEnvelope,
  ): void {
    const reqId = envelope.id?.trim() ?? "";
    if (!reqId) return;
    const key = `${identity.peerId}:${reqId}`;
    const entry = this.activeHttpByKey.get(key);
    if (!entry) return;
    const parsed = RelayTunnelHttpCancelPayloadSchema.safeParse(envelope.payload ?? {});
    const reason = parsed.success && parsed.data.reason ? parsed.data.reason : "CLIENT_ABORTED";
    this.cancelHttpRequestState(entry, reason);
  }

  private async handleHttpRequest(
    identity: { peerId: string; fingerprint: string; deviceId?: string },
    envelope: CloudPortEnvelope,
  ): Promise<void> {
    const reqId = envelope.id ?? "";
    const parsed = RelayTunnelHttpReqPayloadSchema.safeParse(envelope.payload);
    if (!parsed.success) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "http_res",
        id: reqId,
        payload: {
          status: 400,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(
            JSON.stringify({ error: "INVALID_HTTP_TUNNEL_REQUEST", message: parsed.error.message }),
            "utf8",
          ).toString("base64"),
          chunked: false,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const { method, path, headers: rawHeaders, bodyB64 } = parsed.data;
    if (!path.startsWith("/") || path.startsWith("//")) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "http_res",
        id: reqId,
        payload: {
          status: 400,
          headers: { "content-type": "application/json" },
          bodyB64: Buffer.from(
            JSON.stringify({ error: "INVALID_TUNNEL_PATH", message: "Path must start with /" }),
            "utf8",
          ).toString("base64"),
          chunked: false,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const clientAcceptsGzip = acceptsRelayTunnelGzip(rawHeaders);
    const reqHeaders = new Headers();
    if (rawHeaders) {
      for (const [k, v] of Object.entries(rawHeaders)) {
        const lower = k.toLowerCase();
        // Never allow remote peer to forge internal headers or hop-by-hop headers;
        // also strip inner tunnel compression negotiation header before inner Hono dispatch.
        if (
          lower.startsWith("x-nous-internal-") ||
          lower === RELAY_TUNNEL_ACCEPT_ENCODING_HEADER ||
          lower === "host" ||
          lower === "connection" ||
          lower === "content-length"
        ) {
          continue;
        }
        reqHeaders.set(k, v);
      }
    }
    // Map authenticated E2EE peer identity to internal trusted header (static API token never crosses relay)
    reqHeaders.set(INTERNAL_RELAY_SECRET_HEADER, this.internalRelaySecret);
    reqHeaders.set(INTERNAL_RELAY_PEER_HEADER, identity.peerId);
    if (identity.deviceId) {
      reqHeaders.set(INTERNAL_RELAY_DEVICE_HEADER, identity.deviceId);
    }

    const mapKey = reqId ? `${identity.peerId}:${reqId}` : "";
    const reqState: ActiveHttpRequestState = {
      peerId: identity.peerId,
      reqId,
      cancelled: false,
      streamingChunks: false,
      abortController: new AbortController(),
      wakeWaiters: new Set(),
    };
    if (mapKey) {
      const prev = this.activeHttpByKey.get(mapKey);
      if (prev) {
        this.cancelHttpRequestState(prev, "DUPLICATE_REQ_ID");
      }
      this.activeHttpByKey.set(mapKey, reqState);
    }

    try {
      const hasBody =
        method !== "GET" && method !== "HEAD" && typeof bodyB64 === "string" && bodyB64.length > 0;
      const reqInit: RequestInit = {
        method,
        headers: reqHeaders,
        signal: reqState.abortController.signal,
        ...(hasBody ? { body: new Uint8Array(Buffer.from(bodyB64, "base64")) } : {}),
      };

      const request = new Request(`http://127.0.0.1${path}`, reqInit);
      let response: Response;
      try {
        response = await this.getApp().request(request);
      } catch (err) {
        if (reqState.cancelled) return;
        throw err;
      }

      if (reqState.cancelled) {
        void response.body?.cancel().catch(() => undefined);
        return;
      }

      const bodyRead = await this.readResponseBodyWithLimit(response, method, reqState);
      if (reqState.cancelled) return;
      if (!bodyRead.ok) {
        await this.sendHttpResponseTooLarge(identity.peerId, reqId, bodyRead.observedBytes);
        return;
      }
      const resBuf = bodyRead.buffer;
      const resHeaders: Record<string, string> = {};
      response.headers.forEach((v, k) => {
        resHeaders[k] = v;
      });

      let wireBuf = resBuf;
      let bodyEncoding: RelayTunnelBodyEncoding | undefined;
      const existingContentEncoding = response.headers.get("content-encoding")?.trim();
      if (
        clientAcceptsGzip &&
        resBuf.byteLength > RELAY_TUNNEL_HTTP_GZIP_MIN_BYTES &&
        !existingContentEncoding &&
        isCompressibleRelayTunnelContentType(response.headers.get("content-type"))
      ) {
        const compressed = gzipSync(resBuf, { level: RELAY_TUNNEL_HTTP_GZIP_LEVEL });
        if (compressed.byteLength < Math.floor(resBuf.byteLength * 0.9)) {
          wireBuf = compressed;
          bodyEncoding = "gzip";
        }
      }

      if (reqState.cancelled) return;

      // Small single-frame responses bypass the bulk chunked gate so control APIs never starve
      if (wireBuf.byteLength <= RELAY_TUNNEL_HTTP_CHUNK_BYTES) {
        await this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "http_res",
          id: reqId,
          payload: {
            status: response.status,
            headers: resHeaders,
            bodyB64: wireBuf.toString("base64"),
            ...(bodyEncoding ? { bodyEncoding } : {}),
            chunked: false,
            totalBytes: wireBuf.byteLength,
          },
          timestamp: Date.now(),
        });
        return;
      }

      // Pace/bound concurrent bulk chunked transfers per peer to protect /ws/ui, tunnel_ping,
      // control REST requests, and Relay's 4 MiB target buffer from Head-of-Line saturation.
      const acquired = await this.acquireChunkedSlot(identity.peerId, reqState);
      if (!acquired || reqState.cancelled) return;

      try {
        if (this.shouldWaitForBackpressure(identity.peerId)) {
          const drained = await this.waitForBackpressureDrain(identity.peerId, reqState);
          if (!drained || reqState.cancelled) return;
        }
        if (reqState.cancelled) return;

        const totalChunks = Math.ceil(wireBuf.byteLength / RELAY_TUNNEL_HTTP_CHUNK_BYTES);
        reqState.streamingChunks = true;
        const headerSent = await this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "http_res",
          id: reqId,
          payload: {
            status: response.status,
            headers: resHeaders,
            ...(bodyEncoding ? { bodyEncoding } : {}),
            chunked: true,
            totalBytes: wireBuf.byteLength,
            totalChunks,
          },
          timestamp: Date.now(),
        });
        if (!headerSent || reqState.cancelled) return;

        for (let seq = 0; seq < totalChunks; seq += 1) {
          if (reqState.cancelled) break;
          if (this.shouldWaitForBackpressure(identity.peerId)) {
            const drained = await this.waitForBackpressureDrain(identity.peerId, reqState);
            if (!drained || reqState.cancelled) break;
          }
          const start = seq * RELAY_TUNNEL_HTTP_CHUNK_BYTES;
          const slice = wireBuf.subarray(
            start,
            Math.min(wireBuf.byteLength, start + RELAY_TUNNEL_HTTP_CHUNK_BYTES),
          );
          const sent = await this.ctx.cloudPort.sendToPeer(identity.peerId, {
            type: "http_res_chunk",
            id: reqId,
            payload: {
              seq,
              dataB64: slice.toString("base64"),
              final: seq === totalChunks - 1,
            },
            timestamp: Date.now(),
          });
          if (!sent || reqState.cancelled) break;
          if (seq < totalChunks - 1) {
            const keepGoing = await this.yieldBetweenChunks(reqState);
            if (!keepGoing || reqState.cancelled) break;
          }
        }
      } finally {
        reqState.streamingChunks = false;
        this.releaseChunkedSlot(identity.peerId);
      }
    } finally {
      if (mapKey && this.activeHttpByKey.get(mapKey) === reqState) {
        this.activeHttpByKey.delete(mapKey);
      }
    }
  }

  private async readResponseBodyWithLimit(
    response: Response,
    method: string,
    reqState?: ActiveHttpRequestState,
  ): Promise<{ ok: true; buffer: Buffer } | { ok: false; observedBytes: number }> {
    const rawContentLength = response.headers.get("content-length");
    if (method !== "HEAD" && rawContentLength !== null) {
      const trimmed = rawContentLength.trim();
      if (/^\d+$/.test(trimmed)) {
        const declaredBytes = Number(trimmed);
        if (Number.isFinite(declaredBytes) && declaredBytes > this.maxHttpResponseBytes) {
          try {
            await response.body?.cancel();
          } catch {
            // Best-effort cancel
          }
          return { ok: false, observedBytes: declaredBytes };
        }
      }
    }

    if (!response.body) {
      const ab = await response.arrayBuffer();
      if (ab.byteLength > this.maxHttpResponseBytes) {
        return { ok: false, observedBytes: ab.byteLength };
      }
      return { ok: true, buffer: Buffer.from(ab) };
    }

    const reader = response.body.getReader();
    if (reqState) {
      reqState.responseReader = reader;
    }
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        if (reqState?.cancelled) {
          await reader.cancel().catch(() => undefined);
          return { ok: true, buffer: Buffer.alloc(0) };
        }
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > this.maxHttpResponseBytes) {
          await reader.cancel().catch(() => undefined);
          return { ok: false, observedBytes: totalBytes };
        }
        chunks.push(Buffer.from(value));
      }
    } catch (err) {
      if (reqState?.cancelled) {
        return { ok: true, buffer: Buffer.alloc(0) };
      }
      throw err;
    } finally {
      if (reqState && reqState.responseReader === reader) {
        reqState.responseReader = undefined;
      }
      reader.releaseLock();
    }

    return {
      ok: true,
      buffer: chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalBytes),
    };
  }

  private async sendHttpResponseTooLarge(
    peerId: string,
    reqId: string,
    observedBytes: number,
  ): Promise<void> {
    const body = Buffer.from(
      JSON.stringify({
        error: "RELAY_RESPONSE_TOO_LARGE",
        message: `Proxied HTTP response (${observedBytes} bytes) exceeds relay tunnel limit of ${this.maxHttpResponseBytes} bytes`,
        maxBytes: this.maxHttpResponseBytes,
      }),
      "utf8",
    );
    await this.ctx.cloudPort.sendToPeer(peerId, {
      type: "http_res",
      id: reqId,
      payload: {
        status: 502,
        headers: { "content-type": "application/json" },
        bodyB64: body.toString("base64"),
        chunked: false,
        totalBytes: body.byteLength,
      },
      timestamp: Date.now(),
    });
  }

  private acquireChunkedSlot(peerId: string, entry: ActiveHttpRequestState): Promise<boolean> {
    if (entry.cancelled) return Promise.resolve(false);
    let gate = this.peerChunkedGates.get(peerId);
    if (!gate) {
      gate = { active: 0, queue: [] };
      this.peerChunkedGates.set(peerId, gate);
    }
    if (gate.active < this.maxConcurrentChunkedPerPeer) {
      gate.active += 1;
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolveSlot) => {
      const waiter: PeerChunkedGate["queue"][number] = {
        entry,
        resolve: resolveSlot,
        onWake: () => {
          const idx = gate!.queue.indexOf(waiter);
          if (idx >= 0) {
            gate!.queue.splice(idx, 1);
            entry.wakeWaiters.delete(waiter.onWake);
            if (gate!.active === 0 && gate!.queue.length === 0) {
              this.peerChunkedGates.delete(peerId);
            }
            resolveSlot(false);
          }
        },
      };
      entry.wakeWaiters.add(waiter.onWake);
      gate!.queue.push(waiter);
    });
  }

  private releaseChunkedSlot(peerId: string): void {
    const gate = this.peerChunkedGates.get(peerId);
    if (!gate) return;
    gate.active = Math.max(0, gate.active - 1);
    while (gate.active < this.maxConcurrentChunkedPerPeer && gate.queue.length > 0) {
      const next = gate.queue.shift()!;
      next.entry.wakeWaiters.delete(next.onWake);
      if (next.entry.cancelled) {
        next.resolve(false);
        continue;
      }
      gate.active += 1;
      next.resolve(true);
    }
    if (gate.active === 0 && gate.queue.length === 0) {
      this.peerChunkedGates.delete(peerId);
    }
  }

  private shouldWaitForBackpressure(peerId: string): boolean {
    if (this.ctx.cloudPort.getBufferedAmount() > this.backpressureBytes) {
      return true;
    }
    const cooldownUntil = this.peerBackpressureUntil.get(peerId) ?? 0;
    if (cooldownUntil > Date.now()) {
      return true;
    }
    if (cooldownUntil > 0) {
      this.peerBackpressureUntil.delete(peerId);
    }
    return false;
  }

  private sleepAbortable(ms: number, entry: ActiveHttpRequestState): Promise<boolean> {
    if (entry.cancelled) return Promise.resolve(false);
    return new Promise<boolean>((resolveSleep) => {
      let settled = false;
      const onWake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        entry.wakeWaiters.delete(onWake);
        resolveSleep(false);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        entry.wakeWaiters.delete(onWake);
        resolveSleep(!entry.cancelled);
      }, ms);
      timer.unref?.();
      entry.wakeWaiters.add(onWake);
    });
  }

  private yieldBetweenChunks(entry: ActiveHttpRequestState): Promise<boolean> {
    if (entry.cancelled) return Promise.resolve(false);
    if (this.chunkYieldMs > 0) {
      return this.sleepAbortable(this.chunkYieldMs, entry);
    }
    return new Promise<boolean>((resolveYield) => {
      let settled = false;
      const onWake = () => {
        if (settled) return;
        settled = true;
        clearImmediate(imm);
        entry.wakeWaiters.delete(onWake);
        resolveYield(false);
      };
      const imm = setImmediate(() => {
        if (settled) return;
        settled = true;
        entry.wakeWaiters.delete(onWake);
        resolveYield(!entry.cancelled);
      });
      entry.wakeWaiters.add(onWake);
    });
  }

  private async waitForBackpressureDrain(
    peerId: string,
    entry: ActiveHttpRequestState,
    maxWaitMs = 10_000,
  ): Promise<boolean> {
    const deadline = Date.now() + maxWaitMs;
    while (this.shouldWaitForBackpressure(peerId)) {
      if (entry.cancelled || !this.ctx.cloudPort.isEnabled() || Date.now() >= deadline) {
        return false;
      }
      const cooldownUntil = this.peerBackpressureUntil.get(peerId) ?? 0;
      const remainingCooldown = Math.max(0, cooldownUntil - Date.now());
      const waitMs = Math.min(Math.max(15, remainingCooldown), Math.max(1, deadline - Date.now()));
      const ok = await this.sleepAbortable(waitMs, entry);
      if (!ok) return false;
    }
    return !entry.cancelled;
  }

  private async handleVirtualWsOpen(
    identity: { peerId: string; fingerprint: string; deviceId?: string; scopes: ClientDeviceScope[] },
    envelope: CloudPortEnvelope,
  ): Promise<void> {
    const channelId = envelope.id?.trim() || "";
    const parsed = RelayTunnelWsOpenPayloadSchema.safeParse(envelope.payload);
    if (!channelId || !parsed.success) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code: 1008, reason: "INVALID_WS_OPEN" },
        timestamp: Date.now(),
      });
      return;
    }

    const rawPath = parsed.data.path;
    const rawPathname = rawPath.split("?")[0]?.split("#")[0] ?? "";
    if (!rawPath.startsWith("/") || rawPath.startsWith("//")) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code: 1008, reason: "INVALID_WS_OPEN" },
        timestamp: Date.now(),
      });
      return;
    }

    if (
      rawPathname.includes("\\") ||
      rawPathname.split("/").some((seg) => seg === "." || seg === "..")
    ) {
      const reason = rawPathname.startsWith("/ws/browser")
        ? "INVALID_BROWSER_WS_PATH"
        : "UNSUPPORTED_VIRTUAL_WS_PATH";
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code: 1008, reason },
        timestamp: Date.now(),
      });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(rawPath, "http://127.0.0.1");
    } catch {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code: 1008, reason: "INVALID_WS_OPEN" },
        timestamp: Date.now(),
      });
      return;
    }

    const pathname = parsedUrl.pathname;
    const isUiPath = pathname === "/ws/ui";
    const isBrowserCandidate = pathname === "/ws/browser" || pathname.startsWith("/ws/browser/");

    if (!isUiPath && !isBrowserCandidate) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code: 1008, reason: "UNSUPPORTED_VIRTUAL_WS_PATH" },
        timestamp: Date.now(),
      });
      return;
    }

    let browserTarget:
      | {
          nodeId: string;
          profileId: string;
          maxFps: number;
          mode: BrowserStreamMode;
          forceSpectate: boolean;
          leaseId?: string;
          takeoverId?: string;
        }
      | undefined;

    if (isBrowserCandidate) {
      const browserMatch = /^\/ws\/browser\/([^/]+)\/([^/]+)$/.exec(pathname);
      if (!browserMatch) {
        await this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "ws_close",
          id: channelId,
          payload: { code: 1008, reason: "INVALID_BROWSER_WS_PATH" },
          timestamp: Date.now(),
        });
        return;
      }
      let nodeId: string;
      let profileId: string;
      try {
        nodeId = decodeURIComponent(browserMatch[1]!);
        profileId = decodeURIComponent(browserMatch[2]!);
      } catch {
        await this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "ws_close",
          id: channelId,
          payload: { code: 1008, reason: "INVALID_BROWSER_WS_PATH" },
          timestamp: Date.now(),
        });
        return;
      }
      const validSeg = (seg: string) =>
        Boolean(seg && seg.trim() && seg.length <= 256) &&
        seg !== "." &&
        seg !== ".." &&
        !seg.includes("/") &&
        !seg.includes("\\") &&
        !/[\x00-\x1f\x7f]/.test(seg);
      if (!validSeg(nodeId) || !validSeg(profileId)) {
        await this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "ws_close",
          id: channelId,
          payload: { code: 1008, reason: "INVALID_BROWSER_WS_PATH" },
          timestamp: Date.now(),
        });
        return;
      }

      const forceSpectate =
        !identity.scopes.includes("full") && !identity.scopes.includes("admin");
      const rawMaxFps = Number(parsedUrl.searchParams.get("maxFps") ?? 15);
      const maxFps = Number.isFinite(rawMaxFps)
        ? Math.max(1, Math.min(30, Math.trunc(rawMaxFps)))
        : 15;
      const rawMode = parsedUrl.searchParams.get("mode")?.trim().toLowerCase();
      const mode: BrowserStreamMode =
        forceSpectate || rawMode === "spectate" ? "spectate" : "interactive";
      const leaseId =
        parsedUrl.searchParams.get("lease")?.trim() ||
        parsedUrl.searchParams.get("leaseId")?.trim() ||
        undefined;
      const takeoverId =
        parsedUrl.searchParams.get("takeover")?.trim() ||
        parsedUrl.searchParams.get("takeoverId")?.trim() ||
        undefined;

      browserTarget = {
        nodeId,
        profileId,
        maxFps,
        mode,
        forceSpectate,
        ...(leaseId ? { leaseId } : {}),
        ...(takeoverId ? { takeoverId } : {}),
      };
    }

    const mapKey = `${identity.peerId}:${channelId}`;
    const existing = this.virtualWsByKey.get(mapKey);
    if (existing) {
      existing.detach();
      this.virtualWsByKey.delete(mapKey);
    }

    // Cap virtual WS channels per peer (evicting oldest)
    const peerChannels = [...this.virtualWsByKey.entries()]
      .filter(([, entry]) => entry.peerId === identity.peerId)
      .sort((a, b) => a[1].openedAt - b[1].openedAt);
    while (peerChannels.length >= MAX_VIRTUAL_WS_PER_PEER) {
      const oldest = peerChannels.shift();
      if (!oldest) break;
      const [oldKey, oldEntry] = oldest;
      this.virtualWsByKey.delete(oldKey);
      oldEntry.closeRemote(1008, "MAX_CHANNELS_EXCEEDED");
      oldEntry.detach();
    }

    let closed = false;
    await this.ctx.cloudPort.sendToPeer(identity.peerId, {
      type: "ws_opened",
      id: channelId,
      payload: { path: pathname },
      timestamp: Date.now(),
    });

    if (browserTarget) {
      let attachedRef: { detach: () => void } | null = null;
      const closeRemote = (code = 1000, reason = "CLOSED") => {
        if (closed) return;
        closed = true;
        this.virtualWsByKey.delete(mapKey);
        attachedRef?.detach();
        void this.ctx.cloudPort.sendToPeer(identity.peerId, {
          type: "ws_close",
          id: channelId,
          payload: { code, reason },
          timestamp: Date.now(),
        });
      };

      const attached = this.ctx.browserStream.attachVirtualViewer(
        {
          id: mapKey,
          peerId: identity.peerId,
          ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
          isOpen: () => !closed && this.ctx.cloudPort.isEnabled(),
          bufferedAmount: () => this.ctx.cloudPort.getBufferedAmount(),
          send: (raw: string) => {
            if (closed) return;
            void this.ctx.cloudPort.sendToPeer(identity.peerId, {
              type: "ws_frame",
              id: channelId,
              payload: { data: raw },
              timestamp: Date.now(),
            });
          },
          close: closeRemote,
        },
        browserTarget.nodeId,
        browserTarget.profileId,
        {
          maxFps: browserTarget.maxFps,
          mode: browserTarget.mode,
          ...(browserTarget.forceSpectate ? { forceSpectate: true } : {}),
          ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
          ...(browserTarget.leaseId ? { leaseId: browserTarget.leaseId } : {}),
          ...(browserTarget.takeoverId ? { takeoverId: browserTarget.takeoverId } : {}),
        },
      );
      attachedRef = attached;

      if (!closed) {
        this.virtualWsByKey.set(mapKey, {
          peerId: identity.peerId,
          channelId,
          openedAt: Date.now(),
          handleInboundText: attached.handleInboundText,
          detach: () => {
            closed = true;
            attached.detach();
          },
          closeRemote,
        });
      }
      return;
    }

    const closeRemote = (code = 1000, reason = "CLOSED") => {
      if (closed) return;
      closed = true;
      this.virtualWsByKey.delete(mapKey);
      void this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "ws_close",
        id: channelId,
        payload: { code, reason },
        timestamp: Date.now(),
      });
    };

    const attached = this.ctx.uiSockets.attachVirtualClient(
      {
        id: mapKey,
        peerId: identity.peerId,
        ...(identity.deviceId ? { deviceId: identity.deviceId } : {}),
        isOpen: () => !closed && this.ctx.cloudPort.isEnabled(),
        bufferedAmount: () => this.ctx.cloudPort.getBufferedAmount(),
        send: (raw: string) => {
          if (closed) return;
          void this.ctx.cloudPort.sendToPeer(identity.peerId, {
            type: "ws_frame",
            id: channelId,
            payload: { data: raw },
            timestamp: Date.now(),
          });
        },
        close: closeRemote,
      },
      this.ctx.nodeBridge.listConnectedNodeIds(),
    );

    this.virtualWsByKey.set(mapKey, {
      peerId: identity.peerId,
      channelId,
      openedAt: Date.now(),
      handleInboundText: attached.handleInboundText,
      detach: () => {
        closed = true;
        attached.detach();
      },
      closeRemote,
    });
  }

  private handleVirtualWsFrame(
    identity: { peerId: string },
    envelope: CloudPortEnvelope,
  ): void {
    const channelId = envelope.id?.trim() || "";
    const parsed = RelayTunnelWsFramePayloadSchema.safeParse(envelope.payload);
    if (!channelId || !parsed.success) return;
    const entry = this.virtualWsByKey.get(`${identity.peerId}:${channelId}`);
    if (!entry) return;
    entry.handleInboundText(parsed.data.data);
  }

  private handleVirtualWsClose(
    identity: { peerId: string },
    envelope: CloudPortEnvelope,
  ): void {
    const channelId = envelope.id?.trim() || "";
    RelayTunnelWsClosePayloadSchema.safeParse(envelope.payload);
    const mapKey = `${identity.peerId}:${channelId}`;
    const entry = this.virtualWsByKey.get(mapKey);
    if (!entry) return;
    this.virtualWsByKey.delete(mapKey);
    entry.detach();
  }

  private async handleBlobInit(
    identity: { peerId: string },
    envelope: CloudPortEnvelope,
  ): Promise<void> {
    const parsed = RelayTunnelBlobInitPayloadSchema.safeParse(envelope.payload);
    const uploadId =
      parsed.success
        ? parsed.data.uploadId
        : (envelope.id ?? String((envelope.payload as { uploadId?: unknown })?.uploadId ?? ""));
    if (!parsed.success) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "INVALID_BLOB_INIT",
          message: parsed.error.message,
        },
        timestamp: Date.now(),
      });
      return;
    }

    if (parsed.data.totalBytes > this.ctx.maxArtifactUploadBytes) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "PAYLOAD_TOO_LARGE",
          message: `Artifact upload exceeds maximum allowed size of ${this.ctx.maxArtifactUploadBytes} bytes`,
        },
        timestamp: Date.now(),
      });
      return;
    }

    this.sweepAbandonedBlobs();
    const key = `${identity.peerId}:${uploadId}`;
    let peerPendingCount = 0;
    let totalPendingBytes = 0;
    for (const [existingKey, existing] of this.pendingBlobsByKey.entries()) {
      if (existingKey === key) continue;
      if (existing.peerId === identity.peerId) {
        peerPendingCount += 1;
      }
      totalPendingBytes += existing.totalBytes;
    }
    if (peerPendingCount >= MAX_PENDING_BLOBS_PER_PEER) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "TOO_MANY_PENDING_UPLOADS",
          message: `Peer exceeded maximum concurrent pending blob uploads (${MAX_PENDING_BLOBS_PER_PEER})`,
        },
        timestamp: Date.now(),
      });
      return;
    }
    if (totalPendingBytes + parsed.data.totalBytes > MAX_PENDING_BLOBS_TOTAL_BYTES) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "PENDING_BLOB_MEMORY_LIMIT",
          message: `Hub pending blob upload memory budget (${MAX_PENDING_BLOBS_TOTAL_BYTES} bytes) exceeded`,
        },
        timestamp: Date.now(),
      });
      return;
    }

    this.pendingBlobsByKey.set(key, {
      peerId: identity.peerId,
      uploadId,
      mimeType: parsed.data.mimeType,
      totalBytes: parsed.data.totalBytes,
      expectedSha256: parsed.data.sha256,
      sessionId: parsed.data.sessionId,
      chunks: new Map(),
      receivedBytes: 0,
      createdAt: Date.now(),
    });

    await this.ctx.cloudPort.sendToPeer(identity.peerId, {
      type: "blob_ack",
      id: uploadId,
      payload: { uploadId, status: "ready" },
      timestamp: Date.now(),
    });
  }

  private async handleBlobChunk(
    identity: { peerId: string },
    envelope: CloudPortEnvelope,
  ): Promise<void> {
    const parsed = RelayTunnelBlobChunkPayloadSchema.safeParse(envelope.payload);
    if (!parsed.success) return;
    const { uploadId, seq, dataB64 } = parsed.data;
    const key = `${identity.peerId}:${uploadId}`;
    const state = this.pendingBlobsByKey.get(key);
    if (!state) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: { uploadId, error: "UPLOAD_NOT_FOUND", message: `Unknown blob upload: ${uploadId}` },
        timestamp: Date.now(),
      });
      return;
    }
    const buf = Buffer.from(dataB64, "base64");
    const prevChunk = state.chunks.get(seq);
    const nextBytes = state.receivedBytes - (prevChunk?.byteLength ?? 0) + buf.byteLength;
    let globalBufferedBytes = 0;
    for (const [existingKey, existing] of this.pendingBlobsByKey.entries()) {
      globalBufferedBytes += existingKey === key ? nextBytes : existing.receivedBytes;
    }
    if (nextBytes > this.ctx.maxArtifactUploadBytes || globalBufferedBytes > MAX_PENDING_BLOBS_TOTAL_BYTES) {
      this.pendingBlobsByKey.delete(key);
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error:
            nextBytes > this.ctx.maxArtifactUploadBytes
              ? "PAYLOAD_TOO_LARGE"
              : "PENDING_BLOB_MEMORY_LIMIT",
          message:
            nextBytes > this.ctx.maxArtifactUploadBytes
              ? `Artifact upload exceeds maximum allowed size of ${this.ctx.maxArtifactUploadBytes} bytes`
              : `Hub pending blob upload memory budget (${MAX_PENDING_BLOBS_TOTAL_BYTES} bytes) exceeded`,
        },
        timestamp: Date.now(),
      });
      return;
    }
    state.chunks.set(seq, buf);
    state.receivedBytes = nextBytes;
  }

  private async handleBlobDone(
    identity: { peerId: string },
    envelope: CloudPortEnvelope,
  ): Promise<void> {
    const parsed = RelayTunnelBlobDonePayloadSchema.safeParse(envelope.payload);
    const uploadId = parsed.success ? parsed.data.uploadId : (envelope.id ?? "");
    const key = `${identity.peerId}:${uploadId}`;
    const state = this.pendingBlobsByKey.get(key);
    this.pendingBlobsByKey.delete(key);

    if (!parsed.success || !state) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "UPLOAD_NOT_FOUND",
          message: `Unknown or invalid blob completion: ${uploadId}`,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const ordered = [...state.chunks.entries()]
      .sort((a, b) => a[0] - b[0])
      .map(([, b]) => b);
    const data = Buffer.concat(ordered);

    if (data.byteLength !== state.totalBytes) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "BLOB_SIZE_MISMATCH",
          message: `Expected ${state.totalBytes} bytes, received ${data.byteLength}`,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const actualSha256 = createHash("sha256").update(data).digest("hex");
    const expectedSha256 = parsed.data.sha256 ?? state.expectedSha256;
    if (actualSha256 !== expectedSha256) {
      await this.ctx.cloudPort.sendToPeer(identity.peerId, {
        type: "blob_error",
        id: uploadId,
        payload: {
          uploadId,
          error: "BLOB_SHA256_MISMATCH",
          message: `Expected sha256 ${expectedSha256}, computed ${actualSha256}`,
        },
        timestamp: Date.now(),
      });
      return;
    }

    const meta = this.ctx.artifacts.put({
      data,
      mimeType: state.mimeType,
      sessionId: state.sessionId,
    });
    const token = this.ctx.artifacts.signToken(meta.id);
    const relativeDownloadPath = `/api/v1/artifacts/${encodeURIComponent(meta.id)}?token=${encodeURIComponent(token)}`;
    const downloadUrl = `${this.ctx.getBaseUrl()}${relativeDownloadPath}`;

    await this.ctx.cloudPort.sendToPeer(identity.peerId, {
      type: "blob_result",
      id: uploadId,
      payload: {
        uploadId,
        artifact: meta,
        token,
        relativeDownloadPath,
        downloadUrl,
      },
      timestamp: Date.now(),
    });
  }
}
