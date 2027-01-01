import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import {
  MobileCuaStreamClientControlSchema,
  type MobileCuaStreamClosedEvent,
  type MobileCuaStreamFrameEvent,
} from "@nous/protocol";
import { extractMobileCuaErrorCode } from "../mobile-cua-helpers.js";
import type { NodeTransportBridge } from "./node-bridge.js";

export const MOBILE_WS_PING_INTERVAL_MS = 30_000;
export const MOBILE_WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MOBILE_WS_MAX_EARLY_FRAMES = 16;
export const MOBILE_WS_MAX_EARLY_FRAME_BYTES = MOBILE_WS_MAX_BUFFERED_BYTES; // 2 MiB
export const MAX_MOBILE_VIEWERS_PER_DEVICE = 8;

interface MobileViewerEntry {
  streamId: string;
  ws: WebSocket;
  nodeId: string;
  deviceId: string;
  authDeviceId?: string;
  maxFps: number;
  quality: number;
  maxWidth: number;
  format: "jpeg" | "png";
  helloSent: boolean;
  earlyFrames: MobileCuaStreamFrameEvent[];
  earlyFrameBytes: number;
  earlyClosed?: MobileCuaStreamClosedEvent;
  connectedAt: number;
}

export interface MobileStreamProxyOptions {
  nodeBridge: NodeTransportBridge;
  pingIntervalMs?: number;
}

/**
 * Multi-viewer pass-through Mobile Live Screen Stream WS proxy (`/ws/mobile/:nodeId/:deviceId`):
 * - Assigns an independent `streamId` per viewer (cap 8/device) so every viewer owns its own
 *   strict real-`ack` stream without cross-viewer ack starvation.
 * - STRICTLY NEVER fabricates synthetic `ack`! Only forwards genuine client `{ type: "ack", seq }`
 *   messages to `mobile.stream_ack`.
 * - Enforces `assertMobileCuaTransportAllowed(nodeId)` fail-closed, 30s ping/pong eviction,
 *   and 2 MiB bufferedAmount backpressure close (`1008` `"backpressure_timeout"`).
 */
export class MobileStreamProxy {
  private readonly viewersByStreamId = new Map<string, MobileViewerEntry>();
  private readonly viewersByDevice = new Map<string, Set<string>>();
  private readonly viewerAlive = new WeakMap<WebSocket, boolean>();
  private readonly pingIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: MobileStreamProxyOptions) {
    this.pingIntervalMs = opts.pingIntervalMs ?? MOBILE_WS_PING_INTERVAL_MS;
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer || this.pingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const viewer of [...this.viewersByStreamId.values()]) {
        const ws = viewer.ws;
        if (ws.readyState !== ws.OPEN) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        if (this.viewerAlive.get(ws) === false) {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
          continue;
        }
        this.viewerAlive.set(ws, false);
        try {
          ws.ping();
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
      }
    }, this.pingIntervalMs);
    this.heartbeatTimer.unref?.();
  }

  public stopHeartbeat(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }

  public disconnectDevice(authDeviceId: string, code = 4001, reason = "DEVICE_REVOKED"): number {
    let closed = 0;
    for (const viewer of [...this.viewersByStreamId.values()]) {
      if (viewer.authDeviceId !== authDeviceId) continue;
      closed += 1;
      try {
        viewer.ws.close(code, reason);
      } catch {
        // ignore
      }
    }
    return closed;
  }

  public hasActiveMobileStream(nodeId: string, deviceId: string): boolean {
    const viewers = this.viewersByDevice.get(`${nodeId}::${deviceId.trim().toLowerCase()}`);
    return Boolean(viewers && viewers.size > 0);
  }

  private deliverFrameToViewer(viewer: MobileViewerEntry, frame: MobileCuaStreamFrameEvent): void {
    if (viewer.ws.readyState !== viewer.ws.OPEN) return;
    if (viewer.ws.bufferedAmount > MOBILE_WS_MAX_BUFFERED_BYTES) {
      // Never drop frames silently under real-ack pacing and NEVER fabricate synthetic acks.
      try {
        viewer.ws.close(1008, "backpressure_timeout");
      } catch {
        // ignore
      }
      return;
    }
    try {
      viewer.ws.send(JSON.stringify({ type: "frame", ...frame }));
    } catch {
      // ignore send errors on closing socket
    }
  }

  public handleStreamFrame(nodeId: string, frame: MobileCuaStreamFrameEvent): void {
    const viewer = this.viewersByStreamId.get(frame.streamId);
    if (!viewer || viewer.nodeId !== nodeId) return;
    if (!viewer.helloSent) {
      const frameBytes = Buffer.byteLength(frame.dataBase64, "utf8");
      const nextCount = viewer.earlyFrames.length + 1;
      const nextBytes = viewer.earlyFrameBytes + frameBytes;
      if (
        nextCount > MOBILE_WS_MAX_EARLY_FRAMES ||
        nextBytes > MOBILE_WS_MAX_EARLY_FRAME_BYTES
      ) {
        // Never drop frames silently under real-ack pacing and NEVER fabricate synthetic acks.
        viewer.earlyFrames.length = 0;
        viewer.earlyFrameBytes = 0;
        try {
          viewer.ws.close(1008, "backpressure_timeout");
        } catch {
          // ignore
        }
        return;
      }
      viewer.earlyFrames.push(frame);
      viewer.earlyFrameBytes = nextBytes;
      return;
    }
    this.deliverFrameToViewer(viewer, frame);
  }

  public handleStreamClosed(nodeId: string, evt: MobileCuaStreamClosedEvent): void {
    const viewer = this.viewersByStreamId.get(evt.streamId);
    if (!viewer || viewer.nodeId !== nodeId) return;
    if (!viewer.helloSent) {
      viewer.earlyClosed = evt;
      return;
    }
    if (viewer.ws.readyState === viewer.ws.OPEN) {
      try {
        viewer.ws.send(JSON.stringify({ type: "closed", ...evt }));
      } catch {
        // ignore
      }
      try {
        viewer.ws.close(1000, evt.reason.slice(0, 120));
      } catch {
        // ignore
      }
    }
  }

  public closeMobileViewersForNode(nodeId: string, reason: string): void {
    for (const viewer of [...this.viewersByStreamId.values()]) {
      if (viewer.nodeId !== nodeId) continue;
      if (viewer.ws.readyState === viewer.ws.OPEN) {
        try {
          viewer.ws.send(
            JSON.stringify({
              type: "closed",
              streamId: viewer.streamId,
              deviceId: viewer.deviceId,
              reason,
            }),
          );
        } catch {
          // ignore
        }
        try {
          viewer.ws.close(1012, reason);
        } catch {
          // ignore
        }
      }
    }
  }

  public async handleMobileProxySocket(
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
  ): Promise<void> {
    if (!this.opts.nodeBridge.isNodeConnected(nodeId)) {
      ws.send(
        JSON.stringify({
          type: "error",
          deviceId,
          code: "NODE_OFFLINE",
          message: `Node ${nodeId} is offline`,
        }),
      );
      ws.close(4004, "Node offline");
      return;
    }

    try {
      this.opts.nodeBridge.assertMobileCuaTransportAllowed(nodeId);
    } catch (err) {
      ws.send(
        JSON.stringify({
          type: "error",
          deviceId,
          code: extractMobileCuaErrorCode(err) ?? "INSECURE_TRANSPORT_BLOCKED",
          message: err instanceof Error ? err.message : String(err),
        }),
      );
      ws.close(4003, "Insecure transport blocked");
      return;
    }

    const key = `${nodeId}::${deviceId.trim().toLowerCase()}`;
    let deviceViewers = this.viewersByDevice.get(key);
    if (deviceViewers && deviceViewers.size >= MAX_MOBILE_VIEWERS_PER_DEVICE) {
      ws.send(
        JSON.stringify({
          type: "error",
          deviceId,
          code: "TOO_MANY_VIEWERS",
          message: `Maximum concurrent mobile stream viewers (${MAX_MOBILE_VIEWERS_PER_DEVICE}) reached for device "${deviceId}"`,
        }),
      );
      ws.close(1013, "Too many viewers");
      return;
    }

    const streamId = `mstr_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const viewer: MobileViewerEntry = {
      streamId,
      ws,
      nodeId,
      deviceId,
      ...(opts.authDeviceId ? { authDeviceId: opts.authDeviceId } : {}),
      maxFps: opts.maxFps,
      quality: opts.quality,
      maxWidth: opts.maxWidth,
      format: opts.format,
      helloSent: false,
      earlyFrames: [],
      earlyFrameBytes: 0,
      connectedAt: Date.now(),
    };
    this.viewerAlive.set(ws, true);
    ws.on("pong", () => {
      this.viewerAlive.set(ws, true);
    });

    if (!deviceViewers) {
      deviceViewers = new Set<string>();
      this.viewersByDevice.set(key, deviceViewers);
    }
    deviceViewers.add(streamId);
    this.viewersByStreamId.set(streamId, viewer);

    let closed = false;
    let streamStarted = false;
    let streamStopSent = false;

    const stopNodeStreamOnce = () => {
      if (streamStopSent) return;
      streamStopSent = true;
      if (this.opts.nodeBridge.isNodeConnected(nodeId)) {
        void this.opts.nodeBridge
          .callMobileCuaRpc(
            nodeId,
            "mobile.stream_stop",
            { streamId },
            { priority: "control", timeoutMs: 5_000 },
          )
          .catch(() => undefined);
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      viewer.earlyFrames.length = 0;
      viewer.earlyFrameBytes = 0;
      this.viewersByStreamId.delete(streamId);
      const set = this.viewersByDevice.get(key);
      if (set) {
        set.delete(streamId);
        if (set.size === 0) {
          this.viewersByDevice.delete(key);
        }
      }
      if (streamStarted) {
        stopNodeStreamOnce();
      }
    };

    ws.on("message", (raw) => {
      this.viewerAlive.set(ws, true);
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(raw.toString("utf-8"));
      } catch {
        return;
      }

      const parsed = MobileCuaStreamClientControlSchema.safeParse(rawJson);
      if (!parsed.success) {
        return;
      }

      // Real end-to-end ack from client -> Hub -> NodeAgent -> MobileCuaBridge (NEVER fabricated!)
      this.opts.nodeBridge.sendNodeNotification(
        nodeId,
        "mobile.stream_ack",
        { streamId, seq: parsed.data.seq },
        "control",
      );
    });

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      const started = await this.opts.nodeBridge.callMobileCuaRpc<{
        streamId?: string;
        deviceId?: string;
        maxFps?: number;
        format?: "jpeg" | "png";
      }>(
        nodeId,
        "mobile.stream_start",
        {
          streamId,
          deviceId,
          maxFps: opts.maxFps,
          quality: opts.quality,
          maxWidth: opts.maxWidth,
          format: opts.format,
        },
        { priority: "control", timeoutMs: 25_000 },
      );
      streamStarted = true;
      if (closed || ws.readyState !== ws.OPEN) {
        stopNodeStreamOnce();
        return;
      }

      ws.send(
        JSON.stringify({
          type: "hello",
          streamId,
          nodeId,
          deviceId: started?.deviceId ?? deviceId,
          maxFps: started?.maxFps ?? opts.maxFps,
          format: started?.format ?? opts.format,
        }),
      );
      viewer.helloSent = true;

      viewer.earlyFrameBytes = 0;
      for (const queuedFrame of viewer.earlyFrames.splice(0)) {
        this.deliverFrameToViewer(viewer, queuedFrame);
      }
      if (viewer.earlyClosed) {
        const closedEvt = viewer.earlyClosed;
        viewer.earlyClosed = undefined;
        if (ws.readyState === ws.OPEN) {
          try {
            ws.send(JSON.stringify({ type: "closed", ...closedEvt }));
          } catch {
            // ignore
          }
          try {
            ws.close(1000, closedEvt.reason.slice(0, 120));
          } catch {
            // ignore
          }
        }
      }
    } catch (err) {
      if (!closed && ws.readyState === ws.OPEN) {
        const cuaCode = extractMobileCuaErrorCode(err);
        ws.send(
          JSON.stringify({
            type: "error",
            streamId,
            deviceId,
            code: cuaCode ?? "STREAM_START_FAILED",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.close(1011, (cuaCode ?? "Stream start failed").slice(0, 120));
      }
      cleanup();
    }
  }

  public closeAll(): void {
    this.stopHeartbeat();
    for (const viewer of [...this.viewersByStreamId.values()]) {
      try {
        viewer.ws.close();
      } catch {
        // ignore
      }
    }
    this.viewersByStreamId.clear();
    this.viewersByDevice.clear();
  }
}
