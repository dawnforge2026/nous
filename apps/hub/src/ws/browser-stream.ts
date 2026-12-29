import { randomUUID } from "node:crypto";
import type { WebSocket } from "ws";
import type { CoreOrchestrator } from "@nous/core-engine";
import {
  BrowserStreamClientControlSchema,
  type BrowserStreamEventRpc,
  type BrowserStreamFrame,
  type BrowserStreamMode,
  type BrowserTakeoverRecord,
} from "@nous/protocol";
import {
  MAX_BROWSER_VIEWERS_PER_PROFILE,
  type BrowserViewerEntry,
  type InteractiveProfileLock,
  type PausedBrowserLeaseEntry,
} from "../browser-takeover-helpers.js";
import type { NodeTransportBridge } from "./node-bridge.js";

export interface BrowserStreamLockCallbacks {
  getActiveInteractiveProfileLock: (
    nodeId: string,
    profileId: string,
    now?: number,
  ) => InteractiveProfileLock | undefined;
  acquireInteractiveProfileLock: (
    params: Omit<InteractiveProfileLock, "lastActiveAt"> & { now?: number },
  ) => InteractiveProfileLock;
  releaseInteractiveProfileLockByViewer: (
    viewerId: string,
    nodeId: string,
    profileId: string,
  ) => void;
  clearInteractiveProfileLocksForNode: (nodeId: string) => void;
  isInteractiveLockedByOther: (nodeId: string, profileId: string, viewerId: string) => boolean;
  countFrozenSiblingBots: (nodeId: string, profileId: string) => number;
}

export const BROWSER_WS_PING_INTERVAL_MS = 30_000;
export const BROWSER_WS_MAX_BUFFERED_BYTES = 2 * 1024 * 1024; // 2 MiB

export interface BrowserStreamProxyOptions {
  orchestrator: CoreOrchestrator;
  nodeBridge: NodeTransportBridge;
  pausedLeases: Map<string, PausedBrowserLeaseEntry>;
  locks: BrowserStreamLockCallbacks;
  pingIntervalMs?: number;
}

/**
 * Multi-viewer pass-through Browser Takeover WS proxy (`/ws/browser/:nodeId/:profileId`):
 * - Assigns an independent `viewerId` per client (cap 8/profile) so each client owns its own
 *   end-to-end real-`ack` stream without cross-viewer ack starvation.
 * - STRICTLY NEVER fabricates synthetic `ack`! Only forwards `{ type: "ack", seq }` received
 *   from the Web `<canvas>` after `drawImage()` completes.
 * - Enforces `spectate` read-only input guard (`READ_ONLY_SPECTATE`), runtime `set_mode`
 *   upgrades (blocked when `forceSpectate` is set), exclusive `interactiveProfileLocks`,
 *   per-device revocation disconnect (`4001`), 30s ping/pong eviction, and 2 MiB bufferedAmount guard.
 */
export class BrowserStreamProxy {
  private readonly browserViewers = new Map<string, BrowserViewerEntry>();
  private readonly browserViewersByProfile = new Map<string, Set<string>>();
  private readonly viewerAlive = new WeakMap<WebSocket, boolean>();
  private readonly pingIntervalMs: number;
  private heartbeatTimer: NodeJS.Timeout | null = null;

  constructor(private readonly opts: BrowserStreamProxyOptions) {
    this.pingIntervalMs = opts.pingIntervalMs ?? BROWSER_WS_PING_INTERVAL_MS;
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer || this.pingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const viewer of [...this.browserViewers.values()]) {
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

  public disconnectDevice(deviceId: string, code = 4001, reason = "DEVICE_REVOKED"): number {
    let closed = 0;
    for (const viewer of [...this.browserViewers.values()]) {
      if (viewer.deviceId !== deviceId) continue;
      closed += 1;
      try {
        viewer.ws.close(code, reason);
      } catch {
        // ignore
      }
    }
    return closed;
  }

  public hasActiveBrowserStream(nodeId: string, profileId: string): boolean {
    const viewers = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
    return Boolean(viewers && viewers.size > 0);
  }

  public findOtherInteractiveViewer(
    excludeViewerId: string,
    nodeId: string,
    profileId: string,
  ): BrowserViewerEntry | undefined {
    const viewerIds = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
    if (!viewerIds) return undefined;
    for (const otherId of viewerIds) {
      if (otherId === excludeViewerId) continue;
      const other = this.browserViewers.get(otherId);
      if (other && other.mode === "interactive" && other.ws.readyState === other.ws.OPEN) {
        return other;
      }
    }
    return undefined;
  }

  public downgradeViewersForTakeover(
    takeover: Pick<BrowserTakeoverRecord, "id" | "nodeId" | "profileId">,
  ): void {
    const key = `${takeover.nodeId}::${takeover.profileId}`;
    const viewerIds = this.browserViewersByProfile.get(key);
    if (!viewerIds) return;
    for (const viewerId of viewerIds) {
      const viewer = this.browserViewers.get(viewerId);
      if (!viewer || viewer.takeoverId !== takeover.id) continue;
      viewer.takeoverId = undefined;
      if (viewer.mode === "interactive") {
        viewer.mode = "spectate";
        if (viewer.ws.readyState === viewer.ws.OPEN) {
          viewer.ws.send(
            JSON.stringify({
              type: "status",
              profileId: viewer.profileId,
              viewerId: viewer.viewerId,
              connected: true,
              screencasting: true,
              mode: "spectate",
              interactiveLockedByOther: this.opts.locks.isInteractiveLockedByOther(
                viewer.nodeId,
                viewer.profileId,
                viewer.viewerId,
              ),
              pausedBotCount: this.opts.locks.countFrozenSiblingBots(
                viewer.nodeId,
                viewer.profileId,
              ),
            }),
          );
        }
      }
    }
  }

  public deliverToBrowserViewers(
    nodeId: string,
    profileId: string,
    viewerId: string | undefined,
    payload: unknown,
    opts?: { isFrame?: boolean },
  ): void {
    const rawStr = JSON.stringify(payload);
    const sendIfReady = (viewer: BrowserViewerEntry) => {
      if (viewer.ws.readyState !== viewer.ws.OPEN) return;
      if (opts?.isFrame && viewer.ws.bufferedAmount > BROWSER_WS_MAX_BUFFERED_BYTES) {
        // Never silently drop a frame under pacing=ack (which permanently deadlocks ack-paced streaming)
        // and NEVER fabricate synthetic acks — close the stalled viewer so NodeAgent cleanly tears it down.
        try {
          viewer.ws.close(1008, "backpressure_timeout");
        } catch {
          // ignore
        }
        return;
      }
      try {
        viewer.ws.send(rawStr);
      } catch {
        // ignore send errors on closing socket
      }
    };
    if (viewerId) {
      const viewer = this.browserViewers.get(viewerId);
      if (viewer && viewer.nodeId === nodeId && viewer.profileId === profileId) {
        sendIfReady(viewer);
      }
      return;
    }
    const viewerIds = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
    if (!viewerIds || viewerIds.size === 0) return;
    for (const id of viewerIds) {
      const viewer = this.browserViewers.get(id);
      if (viewer) {
        sendIfReady(viewer);
      }
    }
  }

  public handleStreamFrame(nodeId: string, frame: BrowserStreamFrame): void {
    this.deliverToBrowserViewers(nodeId, frame.profileId, frame.viewerId, frame, { isFrame: true });
  }

  public handleStreamEvent(nodeId: string, rpcEvent: BrowserStreamEventRpc): void {
    const { profileId, event } = rpcEvent;
    const targetViewerId = rpcEvent.viewerId ?? event.viewerId;
    if (event.type === "stream_ready") {
      // Hub emits the single enriched stream_ready after browser.stream_start resolves
      return;
    }
    if (event.type === "status") {
      const pausedBotCount = this.opts.locks.countFrozenSiblingBots(nodeId, profileId);
      if (targetViewerId) {
        const viewer = this.browserViewers.get(targetViewerId);
        if (
          viewer &&
          viewer.nodeId === nodeId &&
          viewer.profileId === profileId &&
          viewer.ws.readyState === viewer.ws.OPEN
        ) {
          viewer.ws.send(
            JSON.stringify({
              ...event,
              profileId,
              viewerId: targetViewerId,
              mode: viewer.mode,
              interactiveLockedByOther: this.opts.locks.isInteractiveLockedByOther(
                nodeId,
                profileId,
                targetViewerId,
              ),
              pausedBotCount,
            }),
          );
        }
      } else {
        const viewerIds = this.browserViewersByProfile.get(`${nodeId}::${profileId}`);
        if (viewerIds) {
          for (const vid of viewerIds) {
            const viewer = this.browserViewers.get(vid);
            if (viewer && viewer.ws.readyState === viewer.ws.OPEN) {
              viewer.ws.send(
                JSON.stringify({
                  ...event,
                  profileId,
                  viewerId: vid,
                  mode: viewer.mode,
                  interactiveLockedByOther: this.opts.locks.isInteractiveLockedByOther(
                    nodeId,
                    profileId,
                    vid,
                  ),
                  pausedBotCount,
                }),
              );
            }
          }
        }
      }
      return;
    }
    if (event.type === "tabs") {
      const enrichedTabs = event.tabs.map((tab) => ({
        ...tab,
        paused: Boolean(tab.paused || (tab.leaseId && this.opts.pausedLeases.has(tab.leaseId))),
      }));
      this.deliverToBrowserViewers(nodeId, profileId, targetViewerId, {
        ...event,
        profileId,
        ...(targetViewerId ? { viewerId: targetViewerId } : {}),
        tabs: enrichedTabs,
      });
      return;
    }
    this.deliverToBrowserViewers(nodeId, profileId, targetViewerId, {
      ...event,
      profileId: event.profileId ?? profileId,
      ...(targetViewerId ? { viewerId: targetViewerId } : {}),
    });
  }

  public handleStreamClosed(
    nodeId: string,
    params: { profileId: string; viewerId?: string; reason?: string },
  ): void {
    this.deliverToBrowserViewers(nodeId, params.profileId, params.viewerId, {
      type: "stream_closed",
      profileId: params.profileId,
      ...(params.viewerId ? { viewerId: params.viewerId } : {}),
      ...(params.reason ? { reason: params.reason } : {}),
    });
  }

  public closeBrowserViewersForNode(nodeId: string, reason: string): void {
    this.opts.locks.clearInteractiveProfileLocksForNode(nodeId);
    for (const viewer of [...this.browserViewers.values()]) {
      if (viewer.nodeId !== nodeId) continue;
      if (viewer.ws.readyState === viewer.ws.OPEN) {
        try {
          viewer.ws.send(
            JSON.stringify({
              type: "stream_closed",
              profileId: viewer.profileId,
              viewerId: viewer.viewerId,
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

  public async handleBrowserProxySocket(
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
  ): Promise<void> {
    if (!this.opts.nodeBridge.isNodeConnected(nodeId)) {
      ws.send(
        JSON.stringify({
          type: "error",
          profileId,
          code: "NODE_OFFLINE",
          message: `Node ${nodeId} is offline`,
        }),
      );
      ws.close(4004, "Node offline");
      return;
    }

    const key = `${nodeId}::${profileId}`;
    let profileViewers = this.browserViewersByProfile.get(key);
    if (profileViewers && profileViewers.size >= MAX_BROWSER_VIEWERS_PER_PROFILE) {
      ws.send(
        JSON.stringify({
          type: "error",
          profileId,
          code: "TOO_MANY_VIEWERS",
          message: `Maximum concurrent browser viewers (${MAX_BROWSER_VIEWERS_PER_PROFILE}) reached for profile "${profileId}"`,
        }),
      );
      ws.close(1013, "Too many viewers");
      return;
    }

    const viewerId = `vw_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const effectiveMode: BrowserStreamMode = opts.forceSpectate ? "spectate" : opts.mode;
    const viewer: BrowserViewerEntry = {
      viewerId,
      ws,
      nodeId,
      profileId,
      mode: effectiveMode,
      ...(opts.forceSpectate ? { forceSpectate: true } : {}),
      ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
      ...(opts.leaseId ? { leaseId: opts.leaseId } : {}),
      ...(opts.takeoverId ? { takeoverId: opts.takeoverId } : {}),
      maxFps: opts.maxFps,
      connectedAt: Date.now(),
    };
    this.viewerAlive.set(ws, true);
    ws.on("pong", () => {
      this.viewerAlive.set(ws, true);
    });

    if (!profileViewers) {
      profileViewers = new Set<string>();
      this.browserViewersByProfile.set(key, profileViewers);
    }
    profileViewers.add(viewerId);
    this.browserViewers.set(viewerId, viewer);

    if (viewer.mode === "interactive") {
      this.opts.locks.acquireInteractiveProfileLock({
        viewerId,
        nodeId,
        profileId,
        ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
        ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
      });
    }

    let closed = false;
    let streamStarted = false;
    let streamStopSent = false;

    const stopNodeStreamOnce = () => {
      if (streamStopSent) return;
      streamStopSent = true;
      if (this.opts.nodeBridge.isNodeConnected(nodeId)) {
        void this.opts.nodeBridge
          .callNodeRpc(
            nodeId,
            "browser.stream_stop",
            { profileId, viewerId },
            { priority: "control", timeoutMs: 5000 },
          )
          .catch(() => undefined);
      }
    };

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.browserViewers.delete(viewerId);
      const set = this.browserViewersByProfile.get(key);
      if (set) {
        set.delete(viewerId);
        if (set.size === 0) {
          this.browserViewersByProfile.delete(key);
        }
      }
      this.opts.locks.releaseInteractiveProfileLockByViewer(viewerId, nodeId, profileId);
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

      const parsed = BrowserStreamClientControlSchema.safeParse(rawJson);
      if (!parsed.success) {
        return;
      }

      const msg = parsed.data;
      if (msg.type === "ack") {
        // Real end-to-end ack from Web <canvas> -> Hub -> NodeAgent -> agent-browser (NEVER fabricated)
        this.opts.nodeBridge.sendNodeNotification(
          nodeId,
          "browser.stream_ack",
          { profileId, viewerId, seq: msg.seq },
          "control",
        );
        return;
      }

      if (msg.type === "set_mode") {
        if (viewer.forceSpectate && msg.mode === "interactive") {
          if (ws.readyState === ws.OPEN) {
            ws.send(
              JSON.stringify({
                type: "error",
                profileId,
                viewerId,
                code: "FORBIDDEN_SCOPE",
                message: 'Device scope "read_only" restricts browser streams to spectate mode',
              }),
            );
          }
          return;
        }
        viewer.mode = msg.mode;
        if (msg.leaseId !== undefined) viewer.leaseId = msg.leaseId;
        if (msg.takeoverId !== undefined) viewer.takeoverId = msg.takeoverId;
        if (viewer.mode === "interactive") {
          this.opts.locks.acquireInteractiveProfileLock({
            viewerId,
            nodeId,
            profileId,
            ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
            ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
          });
        } else {
          this.opts.locks.releaseInteractiveProfileLockByViewer(viewerId, nodeId, profileId);
        }
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "status",
              profileId,
              viewerId,
              connected: true,
              screencasting: streamStarted,
              mode: viewer.mode,
              interactiveLockedByOther: this.opts.locks.isInteractiveLockedByOther(
                nodeId,
                profileId,
                viewerId,
              ),
              pausedBotCount: this.opts.locks.countFrozenSiblingBots(nodeId, profileId),
            }),
          );
        }
        return;
      }

      // Input event (`input_mouse`, `input_keyboard`, `input_touch`, `insert_text`)
      if (viewer.mode === "spectate") {
        if (ws.readyState === ws.OPEN) {
          ws.send(
            JSON.stringify({
              type: "error",
              profileId,
              viewerId,
              code: "READ_ONLY_SPECTATE",
              message: "Stream is in read-only spectate mode",
            }),
          );
        }
        return;
      }

      const activeLock = this.opts.locks.getActiveInteractiveProfileLock(nodeId, profileId);
      if (activeLock && activeLock.viewerId === viewerId) {
        activeLock.lastActiveAt = Date.now();
      } else {
        this.opts.locks.acquireInteractiveProfileLock({
          viewerId,
          nodeId,
          profileId,
          ...(viewer.leaseId ? { leaseId: viewer.leaseId } : {}),
          ...(viewer.takeoverId ? { takeoverId: viewer.takeoverId } : {}),
        });
      }

      // Forward input ordered on control lane — NEVER log `insert_text` or input payload!
      this.opts.nodeBridge.sendNodeNotification(
        nodeId,
        "browser.stream_input",
        { profileId, viewerId, event: msg },
        "control",
      );
    });

    ws.on("close", cleanup);
    ws.on("error", cleanup);

    try {
      const started = await this.opts.nodeBridge.callNodeRpc<{
        profileId?: string;
        viewerId?: string;
        streamPort?: number;
        maxFps?: number;
      }>(
        nodeId,
        "browser.stream_start",
        { profileId, viewerId, maxFps: opts.maxFps },
        { priority: "control", timeoutMs: 25_000 },
      );
      streamStarted = true;
      if (closed || ws.readyState !== ws.OPEN) {
        // Client disconnected while browser.stream_start was in flight -> immediately stop orphaned stream
        stopNodeStreamOnce();
        return;
      }
      const nodeRec = this.opts.orchestrator.getNode(nodeId);
      ws.send(
        JSON.stringify({
          type: "stream_ready",
          profileId: started?.profileId ?? profileId,
          viewerId,
          ...(typeof started?.streamPort === "number" ? { streamPort: started.streamPort } : {}),
          mode: viewer.mode,
          ...(nodeRec?.platform ? { nodePlatform: nodeRec.platform } : {}),
          pausedBotCount: this.opts.locks.countFrozenSiblingBots(nodeId, profileId),
        }),
      );
    } catch (err) {
      if (!closed && ws.readyState === ws.OPEN) {
        ws.send(
          JSON.stringify({
            type: "error",
            profileId,
            viewerId,
            code: "STREAM_START_FAILED",
            message: err instanceof Error ? err.message : String(err),
          }),
        );
        ws.close(1011, "Stream start failed");
      }
      cleanup();
    }
  }

  public closeAll(): void {
    this.stopHeartbeat();
    for (const viewer of [...this.browserViewers.values()]) {
      try {
        viewer.ws.close();
      } catch {
        // ignore
      }
    }
    this.browserViewers.clear();
    this.browserViewersByProfile.clear();
  }
}
