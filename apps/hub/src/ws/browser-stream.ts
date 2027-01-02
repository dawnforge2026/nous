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
  type BrowserViewerTransport,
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

  private isViewerOpen(viewer: BrowserViewerEntry): boolean {
    if (viewer.transport) {
      return viewer.transport.isOpen();
    }
    return Boolean(viewer.ws && viewer.ws.readyState === viewer.ws.OPEN);
  }

  private getViewerBufferedAmount(viewer: BrowserViewerEntry): number {
    if (viewer.transport) {
      return viewer.transport.bufferedAmount();
    }
    return viewer.ws?.bufferedAmount ?? 0;
  }

  private sendToViewer(viewer: BrowserViewerEntry, rawStr: string): void {
    if (viewer.transport) {
      viewer.transport.send(rawStr);
      return;
    }
    viewer.ws?.send(rawStr);
  }

  private closeViewer(viewer: BrowserViewerEntry, code?: number, reason?: string): void {
    if (viewer.transport) {
      try {
        viewer.transport.close(code, reason);
      } finally {
        viewer.detach?.();
      }
      return;
    }
    viewer.ws?.close(code, reason);
  }

  public startHeartbeat(): void {
    if (this.heartbeatTimer || this.pingIntervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      for (const viewer of [...this.browserViewers.values()]) {
        const ws = viewer.ws;
        if (!ws) {
          if (viewer.transport && !viewer.transport.isOpen()) {
            try {
              this.closeViewer(viewer, 1001, "TRANSPORT_CLOSED");
            } catch {
              // ignore
            }
          }
          continue;
        }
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
        this.closeViewer(viewer, code, reason);
      } catch {
        // ignore
      }
    }
    return closed;
  }

  public disconnectPeer(peerId: string, code = 4001, reason = "PEER_REVOKED"): number {
    let closed = 0;
    for (const viewer of [...this.browserViewers.values()]) {
      if (viewer.peerId !== peerId) continue;
      closed += 1;
      try {
        this.closeViewer(viewer, code, reason);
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
      if (other && other.mode === "interactive" && this.isViewerOpen(other)) {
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
        if (this.isViewerOpen(viewer)) {
          this.sendToViewer(
            viewer,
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
      if (!this.isViewerOpen(viewer)) return;
      if (opts?.isFrame && this.getViewerBufferedAmount(viewer) > BROWSER_WS_MAX_BUFFERED_BYTES) {
        // Never silently drop a frame under pacing=ack (which permanently deadlocks ack-paced streaming)
        // and NEVER fabricate synthetic acks — close the stalled viewer so NodeAgent cleanly tears it down.
        try {
          this.closeViewer(viewer, 1008, "backpressure_timeout");
        } catch {
          // ignore
        }
        return;
      }
      try {
        this.sendToViewer(viewer, rawStr);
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
          this.isViewerOpen(viewer)
        ) {
          this.sendToViewer(
            viewer,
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
            if (viewer && this.isViewerOpen(viewer)) {
              this.sendToViewer(
                viewer,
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
      if (this.isViewerOpen(viewer)) {
        try {
          this.sendToViewer(
            viewer,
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
          this.closeViewer(viewer, 1012, reason);
        } catch {
          // ignore
        }
      }
    }
  }

  private attachViewerCore(
    nodeId: string,
    profileId: string,
    opts: {
      maxFps: number;
      mode: BrowserStreamMode;
      forceSpectate?: boolean;
      peerId?: string;
      deviceId?: string;
      leaseId?: string;
      takeoverId?: string;
      ws?: WebSocket;
      transport?: BrowserViewerTransport;
    },
  ): {
    viewerId: string | null;
    handleInboundText: (rawText: string) => void;
    detach: () => void;
    ready: Promise<void>;
  } {
    const sendRaw = (payload: string) => {
      if (opts.transport) {
        if (opts.transport.isOpen()) {
          opts.transport.send(payload);
        }
        return;
      }
      if (opts.ws && opts.ws.readyState === opts.ws.OPEN) {
        opts.ws.send(payload);
      }
    };
    const closeEndpoint = (code?: number, reason?: string) => {
      if (opts.transport) {
        opts.transport.close(code, reason);
        return;
      }
      opts.ws?.close(code, reason);
    };
    const isEndpointOpen = () => {
      if (opts.transport) {
        return opts.transport.isOpen();
      }
      return Boolean(opts.ws && opts.ws.readyState === opts.ws.OPEN);
    };

    if (!this.opts.nodeBridge.isNodeConnected(nodeId)) {
      sendRaw(
        JSON.stringify({
          type: "error",
          profileId,
          code: "NODE_OFFLINE",
          message: `Node ${nodeId} is offline`,
        }),
      );
      closeEndpoint(4004, "Node offline");
      return {
        viewerId: null,
        handleInboundText: () => {},
        detach: () => {},
        ready: Promise.resolve(),
      };
    }

    const key = `${nodeId}::${profileId}`;
    let profileViewers = this.browserViewersByProfile.get(key);
    if (profileViewers && profileViewers.size >= MAX_BROWSER_VIEWERS_PER_PROFILE) {
      sendRaw(
        JSON.stringify({
          type: "error",
          profileId,
          code: "TOO_MANY_VIEWERS",
          message: `Maximum concurrent browser viewers (${MAX_BROWSER_VIEWERS_PER_PROFILE}) reached for profile "${profileId}"`,
        }),
      );
      closeEndpoint(1013, "Too many viewers");
      return {
        viewerId: null,
        handleInboundText: () => {},
        detach: () => {},
        ready: Promise.resolve(),
      };
    }

    const viewerId = `vw_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
    const effectiveMode: BrowserStreamMode = opts.forceSpectate ? "spectate" : opts.mode;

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

    const viewer: BrowserViewerEntry = {
      viewerId,
      ...(opts.ws ? { ws: opts.ws } : {}),
      ...(opts.transport ? { transport: opts.transport } : {}),
      detach: cleanup,
      nodeId,
      profileId,
      mode: effectiveMode,
      ...(opts.forceSpectate ? { forceSpectate: true } : {}),
      ...(opts.peerId ? { peerId: opts.peerId } : {}),
      ...(opts.deviceId ? { deviceId: opts.deviceId } : {}),
      ...(opts.leaseId ? { leaseId: opts.leaseId } : {}),
      ...(opts.takeoverId ? { takeoverId: opts.takeoverId } : {}),
      maxFps: opts.maxFps,
      connectedAt: Date.now(),
    };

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

    const handleInboundText = (rawText: string) => {
      if (closed) return;
      let rawJson: unknown;
      try {
        rawJson = JSON.parse(rawText);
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
          if (isEndpointOpen()) {
            sendRaw(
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
        if (isEndpointOpen()) {
          sendRaw(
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
        if (isEndpointOpen()) {
          sendRaw(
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
    };

    const ready = (async () => {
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
        if (closed || !isEndpointOpen()) {
          // Client disconnected while browser.stream_start was in flight -> immediately stop orphaned stream
          stopNodeStreamOnce();
          return;
        }
        const nodeRec = this.opts.orchestrator.getNode(nodeId);
        sendRaw(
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
        if (!closed && isEndpointOpen()) {
          sendRaw(
            JSON.stringify({
              type: "error",
              profileId,
              viewerId,
              code: "STREAM_START_FAILED",
              message: err instanceof Error ? err.message : String(err),
            }),
          );
          closeEndpoint(1011, "Stream start failed");
        }
        cleanup();
      }
    })();

    return {
      viewerId,
      handleInboundText,
      detach: cleanup,
      ready,
    };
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
    this.viewerAlive.set(ws, true);
    ws.on("pong", () => {
      this.viewerAlive.set(ws, true);
    });

    const attached = this.attachViewerCore(nodeId, profileId, {
      ...opts,
      ws,
    });
    if (!attached.viewerId) {
      return;
    }

    ws.on("message", (raw) => {
      this.viewerAlive.set(ws, true);
      attached.handleInboundText(raw.toString("utf-8"));
    });
    ws.on("close", attached.detach);
    ws.on("error", attached.detach);

    await attached.ready;
  }

  /**
   * Attaches a virtual `/ws/browser/:nodeId/:profileId` viewer bridged over an E2EE Relay tunnel,
   * sharing 100% of direct viewer invariants (independent viewerId, 8-viewer cap, real-ack only,
   * `READ_ONLY_SPECTATE` guard, exclusive `interactiveProfileLocks`, `disconnectDevice(4001)`,
   * and backpressure guard).
   */
  public attachVirtualViewer(
    transport: BrowserViewerTransport,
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
  ): {
    viewerId: string | null;
    handleInboundText: (raw: string) => void;
    detach: () => void;
  } {
    const attached = this.attachViewerCore(nodeId, profileId, {
      ...opts,
      peerId: transport.peerId,
      deviceId: opts.deviceId ?? transport.deviceId,
      transport,
    });
    void attached.ready;
    return {
      viewerId: attached.viewerId,
      handleInboundText: attached.handleInboundText,
      detach: attached.detach,
    };
  }

  public closeAll(): void {
    this.stopHeartbeat();
    for (const viewer of [...this.browserViewers.values()]) {
      try {
        this.closeViewer(viewer);
      } catch {
        // ignore
      }
    }
    this.browserViewers.clear();
    this.browserViewersByProfile.clear();
  }
}
