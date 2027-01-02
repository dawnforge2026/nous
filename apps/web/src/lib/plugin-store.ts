import { useEffect, useSyncExternalStore } from "react";
import {
  fetchPlugins,
  reloadPlugins,
  type PluginSummaryBadge,
  type PluginSummaryItem,
  type PluginSurface,
} from "./api.js";
import type { MainRoute } from "./app-routing.js";

export interface PluginSnapshotWsDetail {
  pluginId: string;
  sourceId: string;
  scopeKey: string;
  status: "ok" | "error";
  fetchedAt: number;
  expiresAt: number | null;
  durationMs: number | null;
  summary: PluginSummaryBadge[] | null;
}

export interface PluginsUpdatedWsDetail {
  action?: string;
  pluginId?: string;
  pluginIds?: string[];
  status?: string;
  updatedAt?: number;
}

export interface PluginApprovalResolvedWsDetail {
  approvalId: string;
  sessionId?: string;
  pluginId?: string;
  actionId?: string;
  decision: string;
  resolvedBy?: string;
  resolvedAt?: number;
  source?: string;
}

export interface PluginStoreSnapshot {
  hubUrl: string;
  plugins: PluginSummaryItem[];
  pluginsDir: string;
  loading: boolean;
  loaded: boolean;
  error: string | null;
  revision: number;
}

export interface PluginSlotSurfaceEntry {
  plugin: PluginSummaryItem;
  surface: PluginSurface;
  isDefault: boolean;
  isEnabled: boolean;
  isPendingApproval: boolean;
  isDisabled: boolean;
}

export type WorkstreamsTabSurfaceEntry = PluginSlotSurfaceEntry;

function normalizeHub(url: string | null | undefined): string {
  return (url ?? "").trim().replace(/\/+$/, "");
}

let storeState: PluginStoreSnapshot = {
  hubUrl: "",
  plugins: [],
  pluginsDir: "",
  loading: false,
  loaded: false,
  error: null,
  revision: 0,
};

const storeListeners = new Set<() => void>();
const snapshotEventListeners = new Set<(detail: PluginSnapshotWsDetail) => void>();
const pluginsUpdatedEventListeners = new Set<(detail: PluginsUpdatedWsDetail) => void>();
const approvalResolvedEventListeners = new Set<(detail: PluginApprovalResolvedWsDetail) => void>();

let inFlightFetch: { hubUrl: string; promise: Promise<PluginSummaryItem[]> } | null = null;
let debouncedBadgeRefreshTimer: ReturnType<typeof setTimeout> | null = null;

function emitStoreChange(): void {
  for (const listener of storeListeners) {
    listener();
  }
}

export function getPluginStoreSnapshot(): PluginStoreSnapshot {
  return storeState;
}

export function subscribePluginStore(listener: () => void): () => void {
  storeListeners.add(listener);
  return () => {
    storeListeners.delete(listener);
  };
}

export function subscribePluginSnapshotUpdates(
  listener: (detail: PluginSnapshotWsDetail) => void,
): () => void {
  snapshotEventListeners.add(listener);
  return () => {
    snapshotEventListeners.delete(listener);
  };
}

export function subscribePluginsUpdatedEvents(
  listener: (detail: PluginsUpdatedWsDetail) => void,
): () => void {
  pluginsUpdatedEventListeners.add(listener);
  return () => {
    pluginsUpdatedEventListeners.delete(listener);
  };
}

export function subscribePluginApprovalResolvedEvents(
  listener: (detail: PluginApprovalResolvedWsDetail) => void,
): () => void {
  approvalResolvedEventListeners.add(listener);
  return () => {
    approvalResolvedEventListeners.delete(listener);
  };
}

export function clearHubPluginsStore(): void {
  inFlightFetch = null;
  if (debouncedBadgeRefreshTimer !== null) {
    clearTimeout(debouncedBadgeRefreshTimer);
    debouncedBadgeRefreshTimer = null;
  }
  storeState = {
    hubUrl: "",
    plugins: [],
    pluginsDir: "",
    loading: false,
    loaded: false,
    error: null,
    revision: storeState.revision + 1,
  };
  emitStoreChange();
}

export function upsertPluginInStore(plugin: PluginSummaryItem): void {
  const idx = storeState.plugins.findIndex((p) => p.id === plugin.id);
  const nextPlugins =
    idx >= 0
      ? storeState.plugins.map((p, i) => (i === idx ? plugin : p))
      : [...storeState.plugins, plugin];
  storeState = {
    ...storeState,
    plugins: nextPlugins,
    revision: storeState.revision + 1,
  };
  emitStoreChange();
}

export async function refreshHubPlugins(
  hubUrl: string,
  opts?: { force?: boolean },
): Promise<PluginSummaryItem[]> {
  const base = normalizeHub(hubUrl);
  if (!base) return [];

  if (!opts?.force && inFlightFetch && inFlightFetch.hubUrl === base) {
    return inFlightFetch.promise;
  }

  const isDifferentHub = storeState.hubUrl !== base;
  storeState = {
    ...storeState,
    hubUrl: base,
    ...(isDifferentHub ? { plugins: [], pluginsDir: "", loaded: false } : {}),
    loading: true,
    error: null,
  };
  emitStoreChange();

  const promise = Promise.resolve()
    .then(() => fetchPlugins(base))
    .then((res) => {
      if (storeState.hubUrl !== base) {
        return storeState.plugins;
      }
      storeState = {
        hubUrl: base,
        plugins: res?.plugins ?? [],
        pluginsDir: res?.pluginsDir ?? "",
        loading: false,
        loaded: true,
        error: null,
        revision: storeState.revision + 1,
      };
      emitStoreChange();
      return storeState.plugins;
    })
    .catch((err) => {
      if (storeState.hubUrl === base) {
        storeState = {
          ...storeState,
          loading: false,
          loaded: true,
          error: err instanceof Error ? err.message : String(err ?? "Failed to load plugins"),
        };
        emitStoreChange();
      }
      return storeState.plugins;
    })
    .finally(() => {
      if (inFlightFetch?.promise === promise) {
        inFlightFetch = null;
      }
    });

  inFlightFetch = { hubUrl: base, promise };
  return promise;
}

export async function reloadHubPlugins(hubUrl: string): Promise<PluginSummaryItem[]> {
  const base = normalizeHub(hubUrl);
  if (!base) return [];
  const res = await reloadPlugins(base);
  if (storeState.hubUrl === base || !storeState.hubUrl) {
    storeState = {
      hubUrl: base,
      plugins: res.plugins ?? [],
      pluginsDir: res.pluginsDir ?? storeState.pluginsDir,
      loading: false,
      loaded: true,
      error: null,
      revision: storeState.revision + 1,
    };
    emitStoreChange();
  }
  return res.plugins ?? [];
}

/**
 * Called by `useHubWebSocket` when `/ws/ui` emits durable `kind: "plugins_updated"`.
 * Refreshes the plugin catalog & `summaryBadges` and notifies mounted `PluginCanvasHost` instances.
 */
export function dispatchPluginsUpdatedWsEvent(
  hubUrl: string,
  rawPayload: Record<string, unknown> | null | undefined,
): void {
  const detail: PluginsUpdatedWsDetail = {
    ...(typeof rawPayload?.action === "string" ? { action: rawPayload.action } : {}),
    ...(typeof rawPayload?.pluginId === "string" ? { pluginId: rawPayload.pluginId } : {}),
    ...(Array.isArray(rawPayload?.pluginIds)
      ? { pluginIds: rawPayload.pluginIds.filter((x): x is string => typeof x === "string") }
      : {}),
    ...(typeof rawPayload?.status === "string" ? { status: rawPayload.status } : {}),
    ...(typeof rawPayload?.updatedAt === "number" ? { updatedAt: rawPayload.updatedAt } : {}),
  };

  void refreshHubPlugins(hubUrl, { force: true });
  for (const listener of pluginsUpdatedEventListeners) {
    try {
      listener(detail);
    } catch {
      // Isolate listener errors
    }
  }
}

/**
 * Called by `useHubWebSocket` when `/ws/ui` emits durable `kind: "plugin_snapshot_updated"`.
 * Broadcasts live snapshot metadata to mounted `PluginCanvasHost` instances and keeps
 * `summaryBadges` up to date with zero page reload.
 */
export function dispatchPluginSnapshotUpdatedWsEvent(
  hubUrl: string,
  rawPayload: Record<string, unknown> | null | undefined,
): void {
  if (!rawPayload) return;
  const pluginId = typeof rawPayload.pluginId === "string" ? rawPayload.pluginId.trim() : "";
  const sourceId = typeof rawPayload.sourceId === "string" ? rawPayload.sourceId.trim() : "";
  if (!pluginId || !sourceId) return;

  const detail: PluginSnapshotWsDetail = {
    pluginId,
    sourceId,
    scopeKey: typeof rawPayload.scopeKey === "string" ? rawPayload.scopeKey : "",
    status: rawPayload.status === "error" ? "error" : "ok",
    fetchedAt: typeof rawPayload.fetchedAt === "number" ? rawPayload.fetchedAt : Date.now(),
    expiresAt: typeof rawPayload.expiresAt === "number" ? rawPayload.expiresAt : null,
    durationMs: typeof rawPayload.durationMs === "number" ? rawPayload.durationMs : null,
    summary: Array.isArray(rawPayload.summary)
      ? (rawPayload.summary as PluginSummaryBadge[])
      : null,
  };

  for (const listener of snapshotEventListeners) {
    try {
      listener(detail);
    } catch {
      // Isolate listener errors
    }
  }

  // Keep sidebar summaryBadges fresh in real time (debounced to coalesce multi-source refreshes)
  const base = normalizeHub(hubUrl);
  if (base) {
    if (debouncedBadgeRefreshTimer !== null) {
      clearTimeout(debouncedBadgeRefreshTimer);
    }
    debouncedBadgeRefreshTimer = setTimeout(() => {
      debouncedBadgeRefreshTimer = null;
      void refreshHubPlugins(base, { force: true });
    }, 350);
  }
}

/**
 * Called by `useHubWebSocket` when `/ws/ui` emits durable `kind: "approval_res"`.
 * Notifies mounted `PluginCanvasHost` instances immediately when an L2 plugin action
 * approval is resolved via Needs You or another tab.
 */
export function dispatchPluginApprovalResolvedWsEvent(
  rawPayload: Record<string, unknown> | null | undefined,
): void {
  if (!rawPayload) return;
  const approvalId =
    typeof rawPayload.approvalId === "string" ? rawPayload.approvalId.trim() : "";
  const decision =
    typeof rawPayload.decision === "string" ? rawPayload.decision.trim() : "";
  if (!approvalId || !decision) return;

  const detail: PluginApprovalResolvedWsDetail = {
    approvalId,
    decision,
    ...(typeof rawPayload.sessionId === "string" ? { sessionId: rawPayload.sessionId } : {}),
    ...(typeof rawPayload.pluginId === "string" ? { pluginId: rawPayload.pluginId } : {}),
    ...(typeof rawPayload.actionId === "string" ? { actionId: rawPayload.actionId } : {}),
    ...(typeof rawPayload.resolvedBy === "string" ? { resolvedBy: rawPayload.resolvedBy } : {}),
    ...(typeof rawPayload.resolvedAt === "number" ? { resolvedAt: rawPayload.resolvedAt } : {}),
    ...(typeof rawPayload.source === "string" ? { source: rawPayload.source } : {}),
  };

  for (const listener of approvalResolvedEventListeners) {
    try {
      listener(detail);
    } catch {
      // Isolate listener errors
    }
  }
}

/**
 * React hook subscribing to the live Hub plugin catalog. Automatically fetches when `hubUrl`
 * changes and stays synced with `/ws/ui` `plugins_updated` / `plugin_snapshot_updated` events.
 */
export function useHubPlugins(
  hubUrl: string | null | undefined,
  overridePlugins?: readonly PluginSummaryItem[] | null,
): PluginStoreSnapshot {
  const snap = useSyncExternalStore(
    subscribePluginStore,
    getPluginStoreSnapshot,
    getPluginStoreSnapshot,
  );
  const base = normalizeHub(hubUrl);

  useEffect(() => {
    if (overridePlugins || !base) return;
    if (storeState.hubUrl !== base || (!storeState.loaded && !storeState.loading)) {
      void refreshHubPlugins(base);
    }
  }, [base, overridePlugins]);

  if (overridePlugins) {
    return {
      hubUrl: base,
      plugins: [...overridePlugins],
      pluginsDir: snap.pluginsDir,
      loading: false,
      loaded: true,
      error: null,
      revision: snap.revision,
    };
  }
  return snap;
}

function sortSlotSurfaceEntries(entries: PluginSlotSurfaceEntry[]): PluginSlotSurfaceEntry[] {
  entries.sort((a, b) => {
    const orderA = a.surface.defaultOrder ?? 0;
    const orderB = b.surface.defaultOrder ?? 0;
    if (orderA !== orderB) return orderA - orderB;
    const pidCmp = a.plugin.id.localeCompare(b.plugin.id);
    if (pidCmp !== 0) return pidCmp;
    return a.surface.id.localeCompare(b.surface.id);
  });
  return entries;
}

/**
 * Discovers all `workstreams.tab` plugin surfaces ordered by `defaultOrder` ascending,
 * then `plugin.id`, then `surface.id`. Excludes `invalid` plugins.
 */
export function getWorkstreamsTabSurfaces(
  plugins: readonly PluginSummaryItem[],
): WorkstreamsTabSurfaceEntry[] {
  const entries: WorkstreamsTabSurfaceEntry[] = [];
  for (const plugin of plugins) {
    if (plugin.status === "invalid") continue;
    for (const surface of plugin.surfaces) {
      if (surface.slot !== "workstreams.tab") continue;
      const isEnabled = plugin.status === "enabled";
      const isDefault =
        isEnabled && plugin.slotDefaults?.["workstreams.tab"] === surface.id;
      entries.push({
        plugin,
        surface,
        isDefault,
        isEnabled,
        isPendingApproval: plugin.status === "pending_approval",
        isDisabled: plugin.status === "disabled",
      });
    }
  }
  return sortSlotSurfaceEntries(entries);
}

/**
 * Discovers enabled plugins declaring surfaces with `slot: "workstream.subtab"`
 * ordered by `defaultOrder` ascending, then `plugin.id`, then `surface.id`.
 */
export function getWorkstreamSubtabSurfaces(
  plugins: readonly PluginSummaryItem[],
): PluginSlotSurfaceEntry[] {
  const entries: PluginSlotSurfaceEntry[] = [];
  for (const plugin of plugins) {
    if (plugin.status !== "enabled") continue;
    for (const surface of plugin.surfaces) {
      if (surface.slot !== "workstream.subtab") continue;
      entries.push({
        plugin,
        surface,
        isDefault: plugin.slotDefaults?.["workstream.subtab"] === surface.id,
        isEnabled: true,
        isPendingApproval: false,
        isDisabled: false,
      });
    }
  }
  return sortSlotSurfaceEntries(entries);
}

/**
 * Discovers plugins declaring surfaces with `slot: "sidebar.nav"` (enabled or
 * `pending_approval`) ordered by `defaultOrder` ascending, then `plugin.id`, then `surface.id`.
 */
export function getSidebarNavSurfaces(
  plugins: readonly PluginSummaryItem[],
): PluginSlotSurfaceEntry[] {
  const entries: PluginSlotSurfaceEntry[] = [];
  for (const plugin of plugins) {
    if (plugin.status !== "enabled" && plugin.status !== "pending_approval") continue;
    for (const surface of plugin.surfaces) {
      if (surface.slot !== "sidebar.nav") continue;
      const isEnabled = plugin.status === "enabled";
      entries.push({
        plugin,
        surface,
        isDefault: isEnabled && plugin.slotDefaults?.["sidebar.nav"] === surface.id,
        isEnabled,
        isPendingApproval: plugin.status === "pending_approval",
        isDisabled: false,
      });
    }
  }
  return sortSlotSurfaceEntries(entries);
}

/**
 * Discovers enabled plugins declaring surfaces with `slot: "home.widget"`
 * ordered by `defaultOrder` ascending, then `plugin.id`, then `surface.id`.
 */
export function getHomeWidgetSurfaces(
  plugins: readonly PluginSummaryItem[],
): PluginSlotSurfaceEntry[] {
  const entries: PluginSlotSurfaceEntry[] = [];
  for (const plugin of plugins) {
    if (plugin.status !== "enabled") continue;
    for (const surface of plugin.surfaces) {
      if (surface.slot !== "home.widget") continue;
      entries.push({
        plugin,
        surface,
        isDefault: plugin.slotDefaults?.["home.widget"] === surface.id,
        isEnabled: true,
        isPendingApproval: false,
        isDisabled: false,
      });
    }
  }
  return sortSlotSurfaceEntries(entries);
}

/**
 * Discovers enabled plugins declaring surfaces with `slot: "inspector.pane"`
 * ordered by `defaultOrder` ascending, then `plugin.id`, then `surface.id`.
 */
export function getInspectorPaneSurfaces(
  plugins: readonly PluginSummaryItem[],
): PluginSlotSurfaceEntry[] {
  const entries: PluginSlotSurfaceEntry[] = [];
  for (const plugin of plugins) {
    if (plugin.status !== "enabled") continue;
    for (const surface of plugin.surfaces) {
      if (surface.slot !== "inspector.pane") continue;
      entries.push({
        plugin,
        surface,
        isDefault: plugin.slotDefaults?.["inspector.pane"] === surface.id,
        isEnabled: true,
        isPendingApproval: false,
        isDisabled: false,
      });
    }
  }
  return sortSlotSurfaceEntries(entries);
}

/**
 * Resolves the active default enabled plugin surface for `workstreams.tab`, if any.
 */
export function resolveDefaultWorkstreamsTabSurface(
  plugins: readonly PluginSummaryItem[],
): WorkstreamsTabSurfaceEntry | null {
  const surfaces = getWorkstreamsTabSurfaces(plugins);
  return surfaces.find((entry) => entry.isDefault && entry.isEnabled) ?? null;
}

/**
 * Resolves the route when clicking a top-level Workstreams navigation trigger.
 * Respects `slotDefaults["workstreams.tab"]` unless `forceNative` is true.
 */
export function resolveWorkstreamsNavRoute(
  plugins: readonly PluginSummaryItem[],
  opts?: { forceNative?: boolean },
): MainRoute {
  if (!opts?.forceNative) {
    const defaultEntry = resolveDefaultWorkstreamsTabSurface(plugins);
    if (defaultEntry) {
      return {
        kind: "plugin",
        pluginId: defaultEntry.plugin.id,
        surfaceId: defaultEntry.surface.id,
        slot: "workstreams.tab",
      };
    }
  }
  return { kind: "workstreams" };
}
