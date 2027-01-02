import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  Check,
  Copy,
  Layers,
  Power,
  Puzzle,
  RefreshCw,
  RotateCw,
  ShieldAlert,
  ShieldCheck,
  Star,
} from "lucide-react";
import {
  approvePlugin,
  deletePluginKv,
  fetchPluginKv,
  fetchPluginSourceSnapshot,
  fetchPluginSurfaceBundle,
  HubApiError,
  hubFetch,
  invokePluginAction,
  patchPluginState,
  putPluginKv,
  type PluginActionInvokeResponse,
  type PluginSnapshotResponse,
  type PluginSummaryItem,
  type PluginSurfaceBundleResponse,
} from "../lib/api.js";
import {
  buildPluginSurfaceDocument,
  captureDocumentCraft3ThemeSnapshot,
  executePluginHostAction,
  generatePluginChannelToken,
  isValidPluginRpcRequest,
  PLUGIN_IFRAME_SANDBOX,
  PluginHostError,
  type Craft3ThemeSnapshot,
  type PluginHostPushEventMessage,
  type PluginRpcResponseMessage,
  type PluginSurfaceContext,
} from "../lib/plugin-bridge.js";
import {
  getWorkstreamsTabSurfaces,
  reloadHubPlugins,
  subscribePluginApprovalResolvedEvents,
  subscribePluginSnapshotUpdates,
  subscribePluginsUpdatedEvents,
  upsertPluginInStore,
  useHubPlugins,
} from "../lib/plugin-store.js";
import { copyTextToClipboard, macDragRegionProps } from "../lib/platform.js";
import { formatRelativeTime } from "../lib/rollover-chains.js";
import {
  isTauriDesktop,
  registerPluginSurface,
  unregisterPluginSurface,
} from "../lib/tauri-bridge.js";
import { WorkstreamsSlotSwitcher } from "../views/workstream/WorkstreamsSlotSwitcher.js";
import { Tooltip } from "./ui/Tooltip.js";
import "../styles/plugins-craft3.css";

export interface PluginCanvasHostProps {
  hubUrl: string;
  pluginId: string;
  surfaceId: string;
  slot?: string;
  /** Compact embedded chrome (e.g. inside `workstream.subtab`, `home.widget`, `inspector.pane`) without topbar drag region or Workstreams switcher. */
  compactChrome?: boolean;
  /** Omit the host header bar completely (e.g. inside collapsible `home.widget` cards where the card owns the header). */
  hideHeader?: boolean;
  /** Optional deterministic plugins list override (useful for component/SSR tests). */
  pluginsOverride?: readonly PluginSummaryItem[];
  workstreamId?: string | null;
  isMobileViewport?: boolean;
  isMacOverlay?: boolean;
  topBarLeftInset?: number;
  onOpenWorkstream?: (workstreamId: string) => void;
  onOpenSession?: (sessionId: string) => void;
  onNavigateNeedsYou?: () => void;
  onNavigateWorkstreamsNative?: () => void;
  onNavigateWorkstreamsRecipes?: () => void;
  onNavigatePluginSurface?: (pluginId: string, surfaceId: string, slot?: string) => void;
  onRefreshWorkstreams?: () => void | Promise<unknown>;
  onRefreshSessions?: () => void | Promise<unknown>;
}

interface PendingPluginL2Approval {
  approvalId: string;
  pluginId: string;
  actionId: string;
  actionLabel: string;
  args?: Record<string, string>;
  confirmPrompt: string | null;
  busy: boolean;
}

interface PendingPluginL2Waiter {
  pluginId: string;
  actionId: string;
  args?: Record<string, string>;
  settled: boolean;
  inFlight: boolean;
  resolve: (res: PluginActionInvokeResponse) => void;
  reject: (err: unknown) => void;
}

/**
 * Zero-network sandboxed Plugin Canvas Host (`sandbox="allow-scripts"`, NEVER `allow-same-origin`).
 * Bridges `window.nous` PostMessage RPCs with cryptographic `channelToken` + `evt.source` binding,
 * live Craft 3.0 theme/density synchronization, `/ws/ui` live snapshot updates, and Tauri
 * isolated `nous-plugin` protocol rendering on Desktop.
 */
export function PluginCanvasHost({
  hubUrl,
  pluginId,
  surfaceId,
  slot,
  compactChrome = false,
  hideHeader = false,
  pluginsOverride,
  workstreamId = null,
  isMobileViewport = false,
  isMacOverlay = false,
  topBarLeftInset = 0,
  onOpenWorkstream,
  onOpenSession,
  onNavigateNeedsYou,
  onNavigateWorkstreamsNative,
  onNavigateWorkstreamsRecipes,
  onNavigatePluginSurface,
  onRefreshWorkstreams,
  onRefreshSessions,
}: PluginCanvasHostProps) {
  const store = useHubPlugins(hubUrl, pluginsOverride);
  const plugin = useMemo(
    () => store.plugins.find((p) => p.id === pluginId) ?? null,
    [store.plugins, pluginId],
  );
  const surface = useMemo(
    () => plugin?.surfaces.find((s) => s.id === surfaceId) ?? null,
    [plugin, surfaceId],
  );
  const effectiveSlot = slot ?? surface?.slot ?? "";
  const workstreamsTabSurfaces = useMemo(
    () => getWorkstreamsTabSurfaces(store.plugins),
    [store.plugins],
  );

  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const [bundle, setBundle] = useState<PluginSurfaceBundleResponse | null>(null);
  const [bundleLoading, setBundleLoading] = useState(false);
  const [bundleError, setBundleError] = useState<string | null>(null);
  const [bundleFetchEpoch, setBundleFetchEpoch] = useState(0);

  const [refreshingData, setRefreshingData] = useState(false);
  const [reloadingManifest, setReloadingManifest] = useState(false);
  const [mutatingState, setMutatingState] = useState(false);
  const [hashCopied, setHashCopied] = useState(false);
  const [freshness, setFreshness] = useState<{
    fetchedAt: number | null;
    stale: boolean;
    staleReason: string | null;
  }>({ fetchedAt: null, stale: false, staleReason: null });

  const [pendingL2Approvals, setPendingL2Approvals] = useState<PendingPluginL2Approval[]>([]);
  const pendingL2WaitersRef = useRef<Map<string, PendingPluginL2Waiter>>(new Map());

  const settlePendingL2Approval = useCallback(
    async (
      approvalId: string,
      decision: "allow_once" | "reject",
      opts: { resolveViaHub: boolean },
    ) => {
      const waiter = pendingL2WaitersRef.current.get(approvalId);
      if (!waiter || waiter.settled || waiter.inFlight) return;
      waiter.inFlight = true;
      setPendingL2Approvals((prev) =>
        prev.map((item) => (item.approvalId === approvalId ? { ...item, busy: true } : item)),
      );

      if (opts.resolveViaHub) {
        try {
          await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
            method: "POST",
            body: JSON.stringify({
              decision,
              resolvedBy: "owner-plugin-host",
            }),
          });
        } catch (err) {
          waiter.inFlight = false;
          setPendingL2Approvals((prev) =>
            prev.map((item) => (item.approvalId === approvalId ? { ...item, busy: false } : item)),
          );
          toast.error(err instanceof Error ? err.message : "提交审批决议失败");
          return;
        }
      }

      if (decision === "reject") {
        waiter.settled = true;
        pendingL2WaitersRef.current.delete(approvalId);
        setPendingL2Approvals((prev) => prev.filter((item) => item.approvalId !== approvalId));
        waiter.resolve({
          ok: false,
          status: "error",
          pluginId: waiter.pluginId,
          actionId: waiter.actionId,
          level: "L2",
          approvalId,
          error: "Action rejected by owner",
        });
        return;
      }

      try {
        const result = await invokePluginAction(hubUrl, waiter.pluginId, waiter.actionId, {
          ...(waiter.args !== undefined ? { args: waiter.args } : {}),
          approvalId,
        });
        waiter.settled = true;
        pendingL2WaitersRef.current.delete(approvalId);
        setPendingL2Approvals((prev) => prev.filter((item) => item.approvalId !== approvalId));
        waiter.resolve(result);
      } catch (err) {
        waiter.settled = true;
        pendingL2WaitersRef.current.delete(approvalId);
        setPendingL2Approvals((prev) => prev.filter((item) => item.approvalId !== approvalId));
        waiter.reject(err);
      }
    },
    [hubUrl],
  );

  // Sync external Needs You / cross-tab `approval_res` WS broadcasts with any pending L2 RPC waiters
  useEffect(() => {
    return subscribePluginApprovalResolvedEvents((detail) => {
      const waiter = pendingL2WaitersRef.current.get(detail.approvalId);
      if (!waiter || waiter.settled || waiter.inFlight) return;
      const approved =
        detail.decision === "allow_once" ||
        detail.decision === "allow_session" ||
        detail.decision === "approved";
      void settlePendingL2Approval(detail.approvalId, approved ? "allow_once" : "reject", {
        resolveViaHub: false,
      });
    });
  }, [settlePendingL2Approval]);

  // Clean up any pending L2 RPC waiters on unmount
  useEffect(() => {
    const waiters = pendingL2WaitersRef.current;
    return () => {
      for (const [, waiter] of waiters) {
        if (!waiter.settled) {
          waiter.settled = true;
          waiter.reject(
            new PluginHostError("HOST_UNMOUNTED", "Plugin host unmounted before L2 approval settled"),
          );
        }
      }
      waiters.clear();
    };
  }, []);

  const [initialThemeSnapshot] = useState<Craft3ThemeSnapshot>(() =>
    captureDocumentCraft3ThemeSnapshot(),
  );
  const isDesktop = isTauriDesktop();
  const [desktopUrl, setDesktopUrl] = useState<string | null>(null);
  const [desktopReady, setDesktopReady] = useState(!isDesktop);

  const isCurrentSlotDefault = Boolean(
    plugin &&
      surface &&
      effectiveSlot &&
      plugin.status === "enabled" &&
      plugin.slotDefaults?.[effectiveSlot] === surface.id,
  );

  // Fresh cryptographic channelToken per iframe document identity
  const channelToken = useMemo(() => {
    void pluginId;
    void surfaceId;
    void bundle?.sha256;
    return generatePluginChannelToken();
  }, [pluginId, surfaceId, bundle?.sha256]);

  const channelTokenRef = useRef(channelToken);
  channelTokenRef.current = channelToken;

  const pluginRef = useRef<PluginSummaryItem | null>(plugin);
  pluginRef.current = plugin;

  // Fetch sanitized surface bundle when plugin is enabled
  useEffect(() => {
    if (!hubUrl || !plugin || plugin.status !== "enabled" || !surface) {
      setBundle(null);
      setBundleError(null);
      setBundleLoading(false);
      return undefined;
    }

    const controller = new AbortController();
    let cancelled = false;
    setBundleLoading(true);
    setBundleError(null);

    void fetchPluginSurfaceBundle(hubUrl, plugin.id, surface.id, { signal: controller.signal })
      .then((nextBundle) => {
        if (cancelled) return;
        setBundle((prev) => (prev && prev.sha256 === nextBundle.sha256 ? prev : nextBundle));
        setBundleLoading(false);
      })
      .catch((err) => {
        if (cancelled || controller.signal.aborted) return;
        setBundleError(err instanceof Error ? err.message : String(err ?? "加载插件视图失败"));
        setBundleLoading(false);
      });

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [hubUrl, plugin?.id, plugin?.status, surface?.id, bundleFetchEpoch]);

  // Listen for `/ws/ui` `plugins_updated` events to hot-reload surface bundle without page refresh
  useEffect(() => {
    return subscribePluginsUpdatedEvents((detail) => {
      if (
        !detail.pluginId ||
        detail.pluginId === pluginId ||
        detail.action === "reloaded"
      ) {
        setBundleFetchEpoch((n) => n + 1);
      }
    });
  }, [pluginId]);

  const postToIframe = useCallback((msg: PluginRpcResponseMessage | PluginHostPushEventMessage) => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    try {
      win.postMessage(msg, "*");
    } catch {
      // Ignore detached iframe errors
    }
  }, []);

  const buildInitialContext = useCallback(
    (snap: Craft3ThemeSnapshot): PluginSurfaceContext => ({
      pluginId,
      surfaceId,
      slot: effectiveSlot || "workstreams.tab",
      theme: snap.theme,
      density: snap.density,
      isMobile: isMobileViewport,
      workstreamId,
      config: plugin?.config ?? {},
      sources: (plugin?.dataSources ?? []).map((ds) => ({ id: ds.id, kind: ds.kind })),
    }),
    [pluginId, surfaceId, effectiveSlot, isMobileViewport, workstreamId, plugin?.config, plugin?.dataSources],
  );

  // Build sandboxed zero-network HTML document once per bundle sha256 (live theme/context sync uses postMessage!)
  const docHtml = useMemo(() => {
    if (!bundle) return null;
    const liveTheme = captureDocumentCraft3ThemeSnapshot();
    const ctx: PluginSurfaceContext = {
      pluginId,
      surfaceId,
      slot: effectiveSlot || bundle.slot,
      theme: liveTheme.theme,
      density: liveTheme.density,
      isMobile: isMobileViewport,
      workstreamId,
      config: pluginRef.current?.config ?? {},
      sources: (pluginRef.current?.dataSources ?? []).map((ds) => ({ id: ds.id, kind: ds.kind })),
    };
    return buildPluginSurfaceDocument({
      rawHtml: bundle.html,
      channelToken,
      initialContext: ctx,
      themeSnapshot: liveTheme,
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bundle?.sha256, channelToken, pluginId, surfaceId, effectiveSlot]);

  // Register document with Tauri isolated `nous-plugin` protocol on Desktop
  useEffect(() => {
    if (!docHtml || !isDesktop) {
      setDesktopUrl(null);
      setDesktopReady(true);
      return undefined;
    }

    let cancelled = false;
    let registeredUrl: string | null = null;
    setDesktopReady(false);

    void registerPluginSurface(docHtml)
      .then((url) => {
        if (cancelled) {
          if (url) void unregisterPluginSurface(url);
          return;
        }
        registeredUrl = url;
        setDesktopUrl(url);
        setDesktopReady(true);
      })
      .catch(() => {
        if (!cancelled) {
          setDesktopUrl(null);
          setDesktopReady(true);
        }
      });

    return () => {
      cancelled = true;
      if (registeredUrl) {
        const toRelease = registeredUrl;
        registeredUrl = null;
        void unregisterPluginSurface(toRelease);
      }
    };
  }, [isDesktop, docHtml]);

  // Live Craft 3.0 theme & density sync via MutationObserver (no iframe reload!)
  useEffect(() => {
    if (typeof document === "undefined" || typeof MutationObserver === "undefined") return undefined;
    let lastKey = `${initialThemeSnapshot.theme}:${initialThemeSnapshot.density}`;

    const pushThemeNow = () => {
      const snap = captureDocumentCraft3ThemeSnapshot();
      const nextKey = `${snap.theme}:${snap.density}`;
      if (nextKey === lastKey) return;
      lastKey = nextKey;
      postToIframe({
        protocol: "nous-plugin-rpc-v1",
        kind: "event",
        channelToken: channelTokenRef.current,
        event: "theme",
        payload: snap,
      });
    };

    const obs = new MutationObserver(pushThemeNow);
    obs.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme", "data-density"],
    });
    return () => obs.disconnect();
  }, [initialThemeSnapshot, postToIframe]);

  // Push live context updates (mobile viewport / workstreamId / config) without reloading iframe
  useEffect(() => {
    if (!docHtml) return;
    const snap = captureDocumentCraft3ThemeSnapshot();
    postToIframe({
      protocol: "nous-plugin-rpc-v1",
      kind: "event",
      channelToken: channelTokenRef.current,
      event: "context",
      payload: buildInitialContext(snap),
    });
  }, [docHtml, isMobileViewport, workstreamId, plugin?.config, buildInitialContext, postToIframe]);

  const recordFreshness = useCallback((snapshot: PluginSnapshotResponse) => {
    setFreshness({
      fetchedAt: snapshot.fetchedAt,
      stale: Boolean(snapshot.stale),
      staleReason: snapshot.staleReason ?? null,
    });
  }, []);

  const refreshSources = useCallback(
    async (targetSourceId?: string, opts?: { scopeKey?: string }): Promise<PluginSnapshotResponse[]> => {
      const activePlugin = pluginRef.current;
      if (!activePlugin || activePlugin.status !== "enabled") return [];
      const sourcesToRefresh = targetSourceId
        ? activePlugin.dataSources.filter((ds) => ds.id === targetSourceId)
        : activePlugin.dataSources;
      if (sourcesToRefresh.length === 0) return [];

      setRefreshingData(true);
      try {
        const results = await Promise.all(
          sourcesToRefresh.map(async (ds) => {
            const snap = await fetchPluginSourceSnapshot(hubUrl, activePlugin.id, ds.id, {
              refresh: true,
              ...(opts?.scopeKey ? { scopeKey: opts.scopeKey } : {}),
            });
            recordFreshness(snap);
            postToIframe({
              protocol: "nous-plugin-rpc-v1",
              kind: "event",
              channelToken: channelTokenRef.current,
              event: "data",
              payload: {
                pluginId: activePlugin.id,
                sourceId: ds.id,
                scopeKey: snap.scopeKey,
                snapshot: snap,
              },
            });
            return snap;
          }),
        );
        return results;
      } finally {
        setRefreshingData(false);
      }
    },
    [hubUrl, postToIframe, recordFreshness],
  );

  // Subscribe to `/ws/ui` `plugin_snapshot_updated` for live push into mounted iframe
  useEffect(() => {
    if (!hubUrl || !plugin || plugin.status !== "enabled") return undefined;
    return subscribePluginSnapshotUpdates((detail) => {
      if (detail.pluginId !== pluginId) return;
      void fetchPluginSourceSnapshot(hubUrl, detail.pluginId, detail.sourceId, {
        refresh: false,
        ...(detail.scopeKey ? { scopeKey: detail.scopeKey } : {}),
      })
        .then((snapshot) => {
          recordFreshness(snapshot);
          postToIframe({
            protocol: "nous-plugin-rpc-v1",
            kind: "event",
            channelToken: channelTokenRef.current,
            event: "data",
            payload: {
              pluginId: detail.pluginId,
              sourceId: detail.sourceId,
              scopeKey: detail.scopeKey,
              snapshot,
            },
          });
        })
        .catch(() => {
          // Ignore transient fetch errors during background updates
        });
    });
  }, [hubUrl, plugin?.status, pluginId, postToIframe, recordFreshness]);

  // Host-side PostMessage RPC listener with strict evt.source & channelToken validation
  useEffect(() => {
    if (!docHtml || typeof window === "undefined") return undefined;

    const onMessage = (evt: MessageEvent) => {
      const expectedWin = iframeRef.current?.contentWindow;
      const expectedToken = channelTokenRef.current;
      if (!isValidPluginRpcRequest(evt, expectedWin, expectedToken)) {
        return;
      }

      const { reqId, method, params } = evt.data;
      const respondOk = (result: unknown) => {
        postToIframe({
          protocol: "nous-plugin-rpc-v1",
          kind: "rpc_response",
          channelToken: expectedToken,
          reqId,
          ok: true,
          result,
        });
      };
      const respondErr = (err: unknown) => {
        const code =
          err instanceof PluginHostError
            ? err.code
            : err instanceof HubApiError && err.code
              ? err.code
              : "RPC_ERROR";
        const message = err instanceof Error ? err.message : String(err ?? "Plugin RPC error");
        postToIframe({
          protocol: "nous-plugin-rpc-v1",
          kind: "rpc_response",
          channelToken: expectedToken,
          reqId,
          ok: false,
          error: { code, message },
        });
      };

      void (async () => {
        const activePlugin = pluginRef.current;
        if (!activePlugin || activePlugin.status !== "enabled") {
          throw new PluginHostError("PLUGIN_NOT_ENABLED", "Plugin is not currently enabled");
        }
        const p =
          params && typeof params === "object" && !Array.isArray(params)
            ? (params as Record<string, unknown>)
            : {};

        switch (method) {
          case "getData": {
            const sourceId = typeof p.sourceId === "string" ? p.sourceId.trim() : "";
            if (!sourceId) {
              throw new PluginHostError("INVALID_PARAMS", "getData requires a non-empty sourceId");
            }
            const refresh = Boolean(p.refresh);
            const scopeKey = typeof p.scopeKey === "string" ? p.scopeKey : "";
            const snap = await fetchPluginSourceSnapshot(hubUrl, activePlugin.id, sourceId, {
              refresh,
              ...(scopeKey ? { scopeKey } : {}),
            });
            recordFreshness(snap);
            return snap;
          }

          case "refresh": {
            const sourceId =
              typeof p.sourceId === "string" && p.sourceId.trim() ? p.sourceId.trim() : undefined;
            const scopeKey =
              typeof p.scopeKey === "string" && p.scopeKey.trim() ? p.scopeKey.trim() : undefined;
            const snapshots = await refreshSources(
              sourceId,
              scopeKey ? { scopeKey } : undefined,
            );
            return sourceId ? (snapshots[0] ?? null) : snapshots;
          }

          case "action": {
            const actionName = typeof p.name === "string" ? p.name : "";
            return await executePluginHostAction(actionName, p.payload, {
              hubUrl,
              plugin: activePlugin,
              onOpenWorkstream,
              onOpenSession,
              onToast: (message, tone) => {
                if (tone === "success") toast.success(message);
                else if (tone === "warn") toast.warning(message);
                else if (tone === "error") toast.error(message);
                else toast.info(message);
              },
              onRefreshData: (sourceId, opts) => refreshSources(sourceId, opts),
              onInvokePluginAction: async (req) => {
                const res = await invokePluginAction(hubUrl, activePlugin.id, req.actionId, {
                  ...(req.args !== undefined ? { args: req.args } : {}),
                  ...(req.approvalId !== undefined ? { approvalId: req.approvalId } : {}),
                });
                if (res.status !== "pending_approval" || !res.approvalId) {
                  return res;
                }
                const approvalId = res.approvalId;
                const actionMeta = activePlugin.actions?.find((a) => a.id === req.actionId);
                const actionLabel = actionMeta?.label || req.actionId;
                const confirmPrompt = res.confirmPrompt ?? actionMeta?.confirmPrompt ?? null;

                toast.warning(`插件动作「${actionLabel}」需要审批确认`, {
                  description: confirmPrompt || `${activePlugin.name} · ${req.actionId}`,
                  ...(onNavigateNeedsYou
                    ? {
                        action: {
                          label: "前往 Needs You",
                          onClick: () => onNavigateNeedsYou(),
                        },
                      }
                    : {}),
                });

                return await new Promise<PluginActionInvokeResponse>((resolve, reject) => {
                  pendingL2WaitersRef.current.set(approvalId, {
                    pluginId: activePlugin.id,
                    actionId: req.actionId,
                    ...(req.args !== undefined ? { args: req.args } : {}),
                    settled: false,
                    inFlight: false,
                    resolve,
                    reject,
                  });
                  setPendingL2Approvals((prev) => [
                    ...prev.filter((item) => item.approvalId !== approvalId),
                    {
                      approvalId,
                      pluginId: activePlugin.id,
                      actionId: req.actionId,
                      actionLabel,
                      ...(req.args !== undefined ? { args: req.args } : {}),
                      confirmPrompt,
                      busy: false,
                    },
                  ]);
                });
              },
              onRefreshWorkstreams,
              onRefreshSessions,
            });
          }

          case "storage.get": {
            const key = typeof p.key === "string" ? p.key.trim() : "";
            if (!key) {
              throw new PluginHostError("INVALID_PARAMS", "storage.get requires a non-empty key");
            }
            const res = await fetchPluginKv(hubUrl, activePlugin.id, key);
            return res.found ? res.value : null;
          }

          case "storage.set": {
            const key = typeof p.key === "string" ? p.key.trim() : "";
            if (!key) {
              throw new PluginHostError("INVALID_PARAMS", "storage.set requires a non-empty key");
            }
            const res = await putPluginKv(hubUrl, activePlugin.id, key, p.value);
            return { ok: true, key: res.key, updatedAt: res.updatedAt };
          }

          case "storage.delete": {
            const key = typeof p.key === "string" ? p.key.trim() : "";
            if (!key) {
              throw new PluginHostError("INVALID_PARAMS", "storage.delete requires a non-empty key");
            }
            return await deletePluginKv(hubUrl, activePlugin.id, key);
          }

          default:
            throw new PluginHostError("UNKNOWN_METHOD", `Unknown RPC method: "${method}"`);
        }
      })().then(respondOk, respondErr);
    };

    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [
    docHtml,
    hubUrl,
    onNavigateNeedsYou,
    onOpenSession,
    onOpenWorkstream,
    onRefreshSessions,
    onRefreshWorkstreams,
    postToIframe,
    recordFreshness,
    refreshSources,
  ]);

  // ---------- Host Chrome Actions ----------

  const handleReloadManifest = useCallback(async () => {
    if (reloadingManifest) return;
    setReloadingManifest(true);
    try {
      await reloadHubPlugins(hubUrl);
      setBundleFetchEpoch((n) => n + 1);
      toast.success("已重新加载插件清单与视图");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新加载插件失败");
    } finally {
      setReloadingManifest(false);
    }
  }, [hubUrl, reloadingManifest]);

  const handleApproveAndEnable = useCallback(async () => {
    if (!plugin || mutatingState) return;
    setMutatingState(true);
    try {
      const res = await approvePlugin(hubUrl, plugin.id, {
        enable: true,
        ...(plugin.permissionsHash ? { permissionsHash: plugin.permissionsHash } : {}),
      });
      upsertPluginInStore(res.plugin);
      setBundleFetchEpoch((n) => n + 1);
      toast.success(`已审批并启用插件「${plugin.name}」`);
    } catch (err) {
      if (err instanceof HubApiError && err.status === 409) {
        toast.warning("插件权限清单已变更，正在重新加载最新权限以便复核");
        await reloadHubPlugins(hubUrl).catch(() => undefined);
      } else {
        toast.error(err instanceof Error ? err.message : "审批插件失败");
      }
    } finally {
      setMutatingState(false);
    }
  }, [hubUrl, mutatingState, plugin]);

  const handleToggleEnabled = useCallback(async () => {
    if (!plugin || mutatingState) return;
    if (plugin.status === "pending_approval") {
      await handleApproveAndEnable();
      return;
    }
    setMutatingState(true);
    try {
      const nextEnabled = !plugin.enabled;
      const res = await patchPluginState(hubUrl, plugin.id, { enabled: nextEnabled });
      upsertPluginInStore(res.plugin);
      if (nextEnabled) setBundleFetchEpoch((n) => n + 1);
      toast.success(nextEnabled ? `已启用插件「${plugin.name}」` : `已禁用插件「${plugin.name}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新插件状态失败");
    } finally {
      setMutatingState(false);
    }
  }, [handleApproveAndEnable, hubUrl, mutatingState, plugin]);

  const handleToggleDefaultView = useCallback(async () => {
    if (!plugin || !surface || !effectiveSlot || mutatingState) return;
    setMutatingState(true);
    try {
      if (isCurrentSlotDefault) {
        const res = await patchPluginState(hubUrl, plugin.id, {
          slotDefaults: { [effectiveSlot]: null },
        });
        upsertPluginInStore(res.plugin);
        toast.success("已取消该视图的默认槽位设置");
      } else {
        // Clear any other plugin currently owning the same slot default
        const others = store.plugins.filter(
          (p) => p.id !== plugin.id && Boolean(p.slotDefaults?.[effectiveSlot]),
        );
        for (const other of others) {
          const cleared = await patchPluginState(hubUrl, other.id, {
            slotDefaults: { [effectiveSlot]: null },
          });
          upsertPluginInStore(cleared.plugin);
        }
        const res = await patchPluginState(hubUrl, plugin.id, {
          slotDefaults: { [effectiveSlot]: surface.id },
        });
        upsertPluginInStore(res.plugin);
        toast.success(`已将「${surface.title}」设为默认视图`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新默认视图失败");
    } finally {
      setMutatingState(false);
    }
  }, [effectiveSlot, hubUrl, isCurrentSlotDefault, mutatingState, plugin, store.plugins, surface]);

  const handleCopyPermissionsHash = useCallback(async () => {
    if (!plugin?.permissionsHash) return;
    const ok = await copyTextToClipboard(plugin.permissionsHash);
    if (ok) {
      setHashCopied(true);
      toast.success("已复制权限摘要哈希");
      window.setTimeout(() => setHashCopied(false), 1600);
    } else {
      toast.error("复制失败");
    }
  }, [plugin?.permissionsHash]);

  const isCompactChrome = Boolean(
    compactChrome ||
      effectiveSlot === "workstream.subtab" ||
      effectiveSlot === "home.widget" ||
      effectiveSlot === "inspector.pane",
  );
  const dragProps = isCompactChrome ? {} : macDragRegionProps(Boolean(isMacOverlay));
  const showWorkstreamsSwitcher = effectiveSlot === "workstreams.tab" && !isCompactChrome;

  return (
    <div
      className="nous-plugin-host-root"
      data-testid="plugin-canvas-host"
      data-plugin-id={pluginId}
      data-slot={effectiveSlot || undefined}
      data-compact-chrome={isCompactChrome ? "true" : "false"}
    >
      {/* Compact Craft 3.0 Top Header Bar (omitted when hideHeader is true) */}
      {!hideHeader && (
      <header
        className={`nous-plugin-host-header${isCompactChrome ? " nous-plugin-host-header--compact" : ""}`}
        {...dragProps}
        style={
          isCompactChrome
            ? undefined
            : {
                paddingLeft: Math.max(isMobileViewport ? 10 : 16, topBarLeftInset),
              }
        }
      >
        <div {...dragProps} className="nous-plugin-host-title-group">
          <Tooltip content="零网络沙箱隔离 (sandbox='allow-scripts'，无 allow-same-origin，不暴露凭据)">
            <span
              className="nous-plugin-shield-badge"
              data-testid="plugin-sandbox-shield"
              aria-label="零网络沙箱隔离"
              title="零网络沙箱隔离 (sandbox='allow-scripts', zero-network CSP)"
            >
              <ShieldCheck size={13.5} />
            </span>
          </Tooltip>
          {isCompactChrome ? (
            <span className="nous-plugin-host-title nous-plugin-host-title--compact">
              {surface?.title ?? plugin?.name ?? pluginId}
            </span>
          ) : (
            <h1 {...dragProps} className="nous-plugin-host-title">
              {surface?.title ?? plugin?.name ?? pluginId}
            </h1>
          )}
          {plugin && (
            <span className="ui-badge" style={{ flexShrink: 0, fontSize: 11 }}>
              {plugin.name}
              {plugin.version ? ` v${plugin.version}` : ""}
            </span>
          )}
          {plugin?.status === "enabled" && (freshness.fetchedAt || refreshingData) && (
            <span
              className="nous-plugin-freshness-pill"
              data-testid="plugin-freshness-indicator"
              data-stale={freshness.stale ? "true" : "false"}
              title={freshness.staleReason ?? undefined}
            >
              {refreshingData ? (
                <>
                  <RefreshCw size={10.5} className="nous-spin" />
                  <span>刷新中…</span>
                </>
              ) : freshness.stale ? (
                <>
                  <AlertTriangle size={10.5} />
                  <span>数据已过期</span>
                </>
              ) : (
                <span>更新于 {formatRelativeTime(freshness.fetchedAt!)}</span>
              )}
            </span>
          )}
        </div>

        <div className="nous-plugin-host-actions">
          {plugin?.status === "enabled" && plugin.dataSources.length > 0 && (
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              data-testid="plugin-refresh-data-btn"
              disabled={refreshingData}
              onClick={() => void refreshSources()}
              title="刷新插件数据"
              aria-label="刷新插件数据"
            >
              <RefreshCw size={12.5} className={refreshingData ? "nous-spin" : undefined} />
              <span className="nous-plugin-btn-label">刷新数据</span>
            </button>
          )}

          <button
            type="button"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            data-testid="plugin-reload-btn"
            disabled={reloadingManifest}
            onClick={() => void handleReloadManifest()}
            title="重新加载插件清单与 HTML"
            aria-label="重新加载插件清单"
          >
            <RotateCw size={12.5} className={reloadingManifest ? "nous-spin" : undefined} />
            <span className="nous-plugin-btn-label">重载</span>
          </button>

          {plugin && plugin.status !== "invalid" && (
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${plugin.enabled ? "ui-btn-subtle" : "ui-btn-ghost"}`}
              data-testid="plugin-toggle-enabled-btn"
              disabled={mutatingState}
              onClick={() => void handleToggleEnabled()}
              title={plugin.enabled ? "禁用插件" : "启用插件"}
            >
              <Power size={12.5} />
              <span className="nous-plugin-btn-label">
                {plugin.status === "pending_approval"
                  ? "审批启用"
                  : plugin.enabled
                    ? "已启用"
                    : "已禁用"}
              </span>
            </button>
          )}

          {plugin?.status === "enabled" && surface?.allowSetAsSlotDefault && effectiveSlot && (
            <button
              type="button"
              className={`ui-btn ui-btn-xs ${isCurrentSlotDefault ? "ui-btn-selected" : "ui-btn-ghost"}`}
              data-testid="plugin-set-default-btn"
              data-default={isCurrentSlotDefault ? "true" : "false"}
              disabled={mutatingState}
              onClick={() => void handleToggleDefaultView()}
              title={isCurrentSlotDefault ? "取消默认视图" : "设为当前槽位默认视图"}
            >
              <Star size={12.5} />
              <span className="nous-plugin-btn-label">
                {isCurrentSlotDefault ? "默认视图" : "设为默认"}
              </span>
            </button>
          )}
        </div>
      </header>
      )}

      {/* Workstreams Slot Switcher (always 1-click return to Native Board / Recipes) */}
      {showWorkstreamsSwitcher && onNavigateWorkstreamsNative && (
        <WorkstreamsSlotSwitcher
          activeView={{ pluginId, surfaceId }}
          surfaces={workstreamsTabSurfaces}
          onSelectNative={onNavigateWorkstreamsNative}
          onSelectRecipes={onNavigateWorkstreamsRecipes}
          onSelectPluginSurface={(pid, sid) =>
            onNavigatePluginSurface?.(pid, sid, "workstreams.tab")
          }
        />
      )}

      {/* In-Host L2 Plugin Action Approval Banner (always visible even when hideHeader is true) */}
      {pendingL2Approvals.map((item) => (
        <div
          key={item.approvalId}
          className="nous-plugin-l2-banner"
          data-testid="plugin-l2-approval-banner"
          data-approval-id={item.approvalId}
          role="alert"
        >
          <div className="nous-plugin-l2-banner-main">
            <ShieldAlert size={15} color="var(--status-warn)" style={{ flexShrink: 0, marginTop: 1 }} />
            <div className="nous-plugin-l2-banner-copy">
              <div className="nous-plugin-l2-banner-title">
                <span>L2 动作待确认：{item.actionLabel}</span>
                <code className="mono">{item.actionId}</code>
              </div>
              {item.confirmPrompt && (
                <div className="nous-plugin-l2-banner-prompt">{item.confirmPrompt}</div>
              )}
            </div>
          </div>
          <div className="nous-plugin-l2-banner-actions">
            <button
              type="button"
              className="ui-btn ui-btn-primary ui-btn-xs"
              data-testid="plugin-l2-approve-btn"
              disabled={item.busy}
              onClick={() =>
                void settlePendingL2Approval(item.approvalId, "allow_once", { resolveViaHub: true })
              }
            >
              <ShieldCheck size={12.5} />
              <span>{item.busy ? "执行中…" : "Approve & Run"}</span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-danger ui-btn-xs"
              data-testid="plugin-l2-deny-btn"
              disabled={item.busy}
              onClick={() =>
                void settlePendingL2Approval(item.approvalId, "reject", { resolveViaHub: true })
              }
            >
              <span>Deny</span>
            </button>
            {onNavigateNeedsYou && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                data-testid="plugin-l2-open-needs-you-btn"
                disabled={item.busy}
                onClick={onNavigateNeedsYou}
              >
                <span>Needs You</span>
              </button>
            )}
          </div>
        </div>
      ))}

      {/* Body: Lifecycle States or Sandboxed Iframe */}
      {!plugin ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-not-found-state">
          <div className="nous-plugin-audit-card">
            <div className="nous-plugin-audit-head">
              <div className="nous-plugin-audit-title-wrap">
                <h2 className="nous-plugin-audit-title">
                  <Puzzle size={16} color="var(--text-muted)" />
                  <span>{store.loading ? "正在加载插件列表…" : `未找到插件「${pluginId}」`}</span>
                </h2>
                <p className="nous-plugin-audit-desc">
                  {store.loading
                    ? "正在向 Hub 查询已安装的插件清单。"
                    : "请确认插件目录中存在有效的 nous-plugin.json 并点击重新加载。"}
                </p>
              </div>
            </div>
            <div className="nous-plugin-audit-footer">
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                onClick={() => void handleReloadManifest()}
                disabled={reloadingManifest}
              >
                <RotateCw size={13} className={reloadingManifest ? "nous-spin" : undefined} />
                <span>重新加载插件</span>
              </button>
              {onNavigateWorkstreamsNative && (
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  onClick={onNavigateWorkstreamsNative}
                >
                  <Layers size={13} />
                  <span>返回需求看板</span>
                </button>
              )}
            </div>
          </div>
        </div>
      ) : plugin.status === "invalid" ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-invalid-state">
          <div className="nous-plugin-audit-card">
            <div className="nous-plugin-audit-head">
              <div className="nous-plugin-audit-title-wrap">
                <h2 className="nous-plugin-audit-title">
                  <AlertTriangle size={16} color="var(--status-danger)" />
                  <span>插件清单无效：{plugin.name}</span>
                  <span className="ui-badge ui-badge-danger">invalid</span>
                </h2>
                <p className="nous-plugin-audit-desc">
                  Hub 在加载该插件时检测到配置或安全校验错误，修复后点击重载即可恢复。
                </p>
              </div>
            </div>
            <div className="nous-settings-plugin-error" data-testid="plugin-invalid-error">
              {plugin.error || "Unknown manifest validation error"}
            </div>
            <div className="nous-plugin-audit-footer">
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                onClick={() => void handleReloadManifest()}
                disabled={reloadingManifest}
              >
                <RotateCw size={13} className={reloadingManifest ? "nous-spin" : undefined} />
                <span>重新加载</span>
              </button>
            </div>
          </div>
        </div>
      ) : plugin.status === "pending_approval" ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-approval-card">
          <div className="nous-plugin-audit-card">
            <div className="nous-plugin-audit-head">
              <div className="nous-plugin-audit-title-wrap">
                <h2 className="nous-plugin-audit-title">
                  <ShieldAlert size={17} color="var(--status-warn)" />
                  <span>待审批插件：{plugin.name}</span>
                  {plugin.version && <span className="ui-badge">v{plugin.version}</span>}
                  <span className="ui-badge ui-badge-warn">pending_approval</span>
                </h2>
                <p className="nous-plugin-audit-desc">
                  {plugin.description ||
                    "此插件尚未审批或权限清单已发生变更。请核对以下声明的能力与数据源后再批准启用。"}
                </p>
              </div>
            </div>

            {plugin.permissionsHash && (
              <div className="nous-plugin-hash-row" data-testid="plugin-permissions-hash">
                <span>
                  权限摘要 (Anti-TOCTOU):{" "}
                  <code className="mono">{plugin.permissionsHash.slice(0, 16)}…</code>
                </span>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  onClick={() => void handleCopyPermissionsHash()}
                >
                  {hashCopied ? <Check size={11.5} /> : <Copy size={11.5} />}
                  <span>{hashCopied ? "已复制" : "复制完整 Hash"}</span>
                </button>
              </div>
            )}

            <div className="nous-plugin-perm-grid">
              <PermissionAuditBox
                title="Host Actions (宿主交互)"
                items={plugin.permissions?.hostActions ?? []}
              />
              <PermissionAuditBox
                title="Exec Nodes (允许执行节点)"
                items={plugin.permissions?.execNodes ?? []}
              />
              <PermissionAuditBox
                title="Exec Commands (允许命令)"
                items={plugin.permissions?.execCommands ?? []}
              />
              <PermissionAuditBox
                title="HTTP Domains (服务端拉取域名)"
                items={plugin.permissions?.httpDomains ?? []}
              />
              <PermissionAuditBox
                title="External Link Domains (外链白名单)"
                items={plugin.permissions?.externalLinkDomains ?? []}
              />
              <PermissionAuditBox
                title="Data Sources (声明数据源)"
                items={plugin.dataSources.map((ds) => {
                  if (ds.kind === "nous_query") return `${ds.id} · nous_query:${ds.query}`;
                  if (ds.kind === "command") return `${ds.id} · cmd:${ds.command} (${ds.target.scope})`;
                  if (ds.kind === "http_json") return `${ds.id} · http:${ds.url}`;
                  return `${ds.id} · collector:${ds.runtime} ${ds.script}`;
                })}
              />
              {plugin.actions.length > 0 && (
                <PermissionAuditBox
                  title="Actions (声明动作)"
                  items={plugin.actions.map((a) => `${a.id} · ${a.level} ${a.kind}`)}
                />
              )}
            </div>

            <div className="nous-plugin-audit-footer">
              <span style={{ fontSize: 12, color: "var(--text-muted)" }}>
                视图运行在零网络沙箱内，不会暴露任何 Hub Token 或本地密钥。
              </span>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-sm"
                  onClick={() => void handleReloadManifest()}
                  disabled={reloadingManifest}
                >
                  <RotateCw size={13} className={reloadingManifest ? "nous-spin" : undefined} />
                  <span>刷新清单</span>
                </button>
                <button
                  type="button"
                  className="ui-btn ui-btn-primary ui-btn-sm"
                  data-testid="plugin-approve-enable-btn"
                  disabled={mutatingState}
                  onClick={() => void handleApproveAndEnable()}
                >
                  <ShieldCheck size={14} />
                  <span>{mutatingState ? "审批中…" : "Approve & Enable"}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      ) : plugin.status === "disabled" ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-disabled-state">
          <div className="nous-plugin-audit-card">
            <div className="nous-plugin-audit-head">
              <div className="nous-plugin-audit-title-wrap">
                <h2 className="nous-plugin-audit-title">
                  <Power size={16} color="var(--text-muted)" />
                  <span>插件已禁用：{plugin.name}</span>
                  <span className="ui-badge">disabled</span>
                </h2>
                <p className="nous-plugin-audit-desc">
                  该插件已通过权限审批，但当前处于停用状态。启用后将立即挂载零网络画布。
                </p>
              </div>
            </div>
            <div className="nous-plugin-audit-footer">
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                data-testid="plugin-enable-btn"
                disabled={mutatingState}
                onClick={() => void handleToggleEnabled()}
              >
                <Power size={13} />
                <span>{mutatingState ? "启用中…" : "启用插件"}</span>
              </button>
            </div>
          </div>
        </div>
      ) : !surface ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-surface-missing-state">
          <div className="nous-plugin-audit-card">
            <h2 className="nous-plugin-audit-title">
              <AlertTriangle size={16} color="var(--status-warn)" />
              <span>未找到视图「{surfaceId}」</span>
            </h2>
            <p className="nous-plugin-audit-desc">
              插件「{plugin.name}」未声明 ID 为 <code>{surfaceId}</code> 的视图入口。
            </p>
          </div>
        </div>
      ) : bundleError ? (
        <div className="nous-plugin-state-scroll" data-testid="plugin-bundle-error-state">
          <div className="nous-plugin-audit-card">
            <h2 className="nous-plugin-audit-title">
              <AlertTriangle size={16} color="var(--status-danger)" />
              <span>加载插件画布失败</span>
            </h2>
            <div className="nous-settings-plugin-error">{bundleError}</div>
            <div className="nous-plugin-audit-footer">
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                onClick={() => setBundleFetchEpoch((n) => n + 1)}
              >
                <RefreshCw size={13} />
                <span>重试加载</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        <div className="nous-plugin-stage" data-testid="plugin-canvas-stage">
          {bundleLoading || !docHtml || !desktopReady ? (
            <div
              style={{
                flex: 1,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                gap: 8,
                color: "var(--text-muted)",
                fontSize: 13,
              }}
            >
              <RefreshCw size={14} className="nous-spin" />
              <span>正在初始化零网络插件沙箱…</span>
            </div>
          ) : desktopUrl ? (
            <iframe
              ref={iframeRef}
              title={`${plugin.name} — ${surface.title}`}
              className="nous-plugin-iframe"
              data-testid="plugin-canvas-iframe"
              sandbox={PLUGIN_IFRAME_SANDBOX}
              referrerPolicy="no-referrer"
              src={desktopUrl}
            />
          ) : (
            <iframe
              ref={iframeRef}
              title={`${plugin.name} — ${surface.title}`}
              className="nous-plugin-iframe"
              data-testid="plugin-canvas-iframe"
              sandbox={PLUGIN_IFRAME_SANDBOX}
              referrerPolicy="no-referrer"
              srcDoc={docHtml}
            />
          )}
        </div>
      )}
    </div>
  );
}

function PermissionAuditBox({ title, items }: { title: string; items: readonly string[] }) {
  return (
    <div className="nous-plugin-perm-box">
      <div className="nous-plugin-perm-box-title">
        <span>{title}</span>
        <span>{items.length}</span>
      </div>
      {items.length === 0 ? (
        <span style={{ fontSize: 11.5, color: "var(--text-faint)" }}>无声明 (None)</span>
      ) : (
        <div className="nous-plugin-perm-chips">
          {items.map((item) => (
            <span key={item} className="nous-plugin-perm-chip">
              {item}
            </span>
          ))}
        </div>
      )}
    </div>
  );
}
