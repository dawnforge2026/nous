import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import { Gauge } from "lucide-react";
import {
  fetchFleetCliVersions,
  fetchProviderQuota,
  HubApiError,
  refreshProviderQuota,
  updateNodeCli,
  type CliVersionEntry,
  type FleetCliVersionsResponse,
  type ProviderQuotaResponse,
} from "../lib/api.js";
import { copyTextToClipboard } from "../lib/platform.js";
import {
  applyCliUpdateSuccessToFleet,
  collectOutdatedCliItems,
  extractQuotaNodes,
  persistSelectedNodeId,
  QUOTA_POPOVER_NODE_STORAGE_KEY,
  readPersistedNodeId,
  resolveSelectedQuotaNodeId,
  summarizeQuotaTriggerStatus,
  type OutdatedCliItem,
  type QuotaPopoverTab,
} from "../lib/provider-quota-helpers.js";

export const PROVIDER_QUOTA_UPDATED_EVENT = "nous:provider-quota-updated";

export * from "../lib/provider-quota-helpers.js";
export {
  ProviderQuotaPopoverPanel,
  type ProviderQuotaPopoverPanelProps,
} from "./ProviderQuotaPopoverPanel.js";

const LazyProviderQuotaPopoverPanel = lazy(() =>
  import("./ProviderQuotaPopoverPanel.js").then((m) => ({
    default: m.ProviderQuotaPopoverPanel,
  })),
);

export interface ProviderQuotaPopoverProps {
  hubUrl: string;
  compact?: boolean;
  onNavigateNodes?: () => void;
  onNavigateSettings?: () => void;
}

export function ProviderQuotaPopover({
  hubUrl,
  compact = false,
  onNavigateNodes,
  onNavigateSettings,
}: ProviderQuotaPopoverProps) {
  const [open, setOpen] = useState(false);
  const [activeTab, setActiveTab] = useState<QuotaPopoverTab>("quota");
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(() => readPersistedNodeId());
  const [quotaLoading, setQuotaLoading] = useState(false);
  const [cliLoading, setCliLoading] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const [checkingClaudeNodeId, setCheckingClaudeNodeId] = useState<string | null>(null);
  const [quota, setQuota] = useState<ProviderQuotaResponse | null>(null);
  const [fleetCli, setFleetCli] = useState<FleetCliVersionsResponse | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [updatingKeys, setUpdatingKeys] = useState<Set<string>>(() => new Set());
  const [updatingAll, setUpdatingAll] = useState(false);
  const [busyPrompts, setBusyPrompts] = useState<Record<string, string>>({});
  const [updateErrors, setUpdateErrors] = useState<Record<string, string>>({});
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [upToDateExpanded, setUpToDateExpanded] = useState(false);
  const quotaAbortRef = useRef<AbortController | null>(null);
  const cliAbortRef = useRef<AbortController | null>(null);
  const cliLoadedRef = useRef(false);

  const loadQuotaSnapshot = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!hubUrl) return;
      quotaAbortRef.current?.abort();
      const ctrl = new AbortController();
      quotaAbortRef.current = ctrl;
      if (!opts?.silent) {
        setQuotaLoading(true);
        setLoadError(null);
      }
      try {
        const quotaRes = await fetchProviderQuota(hubUrl, { signal: ctrl.signal });
        if (ctrl.signal.aborted) return;
        setQuota(quotaRes);
        const nodes = extractQuotaNodes(quotaRes);
        setSelectedNodeId((prev) => resolveSelectedQuotaNodeId(nodes, prev));
      } catch (err) {
        if (ctrl.signal.aborted) return;
        if (!opts?.silent) {
          setLoadError(err instanceof Error ? err.message : "加载配额失败");
        }
      } finally {
        if (!ctrl.signal.aborted && !opts?.silent) {
          setQuotaLoading(false);
        }
      }
    },
    [hubUrl],
  );

  const loadCliVersions = useCallback(async () => {
    if (!hubUrl) return;
    cliAbortRef.current?.abort();
    const ctrl = new AbortController();
    cliAbortRef.current = ctrl;
    setCliLoading(true);
    try {
      const cliRes = await fetchFleetCliVersions(hubUrl, { signal: ctrl.signal });
      if (ctrl.signal.aborted) return;
      cliLoadedRef.current = true;
      setFleetCli(cliRes);
      if (cliRes.totalOutdated === 0) {
        setUpToDateExpanded(true);
      }
    } catch {
      // Non-blocking background CLI check failure never blocks quota display
    } finally {
      if (!ctrl.signal.aborted) {
        setCliLoading(false);
      }
    }
  }, [hubUrl]);

  // Reset cached CLI load flag if user switches Hub URL
  useEffect(() => {
    cliLoadedRef.current = false;
  }, [hubUrl]);

  // Decoupled open load: render SWR quota snapshot immediately (<50ms) and load CLI versions independently in background
  useEffect(() => {
    if (!open) {
      quotaAbortRef.current?.abort();
      cliAbortRef.current?.abort();
      return;
    }
    void loadQuotaSnapshot();
    void loadCliVersions();
    return () => {
      quotaAbortRef.current?.abort();
      cliAbortRef.current?.abort();
    };
  }, [open, loadQuotaSnapshot, loadCliVersions]);

  // Ensure CLI Versions tab triggers a fetch if opened before background fetch succeeded
  useEffect(() => {
    if (open && activeTab === "cli" && !cliLoadedRef.current && !cliLoading) {
      void loadCliVersions();
    }
  }, [open, activeTab, cliLoading, loadCliVersions]);

  // Smoothly apply fresh SWR revalidation once Hub finishes background probe (via WS push + gentle fallback poll)
  const isBackgroundRefreshing = Boolean(quota?.refreshing);
  useEffect(() => {
    if (!open || !hubUrl) return;
    const onQuotaUpdated = () => {
      void loadQuotaSnapshot({ silent: true });
    };
    window.addEventListener(PROVIDER_QUOTA_UPDATED_EVENT, onQuotaUpdated);

    let pollTimer: number | null = null;
    if (isBackgroundRefreshing) {
      pollTimer = window.setInterval(() => {
        void loadQuotaSnapshot({ silent: true });
      }, 1000);
    }
    return () => {
      window.removeEventListener(PROVIDER_QUOTA_UPDATED_EVENT, onQuotaUpdated);
      if (pollTimer !== null) {
        window.clearInterval(pollTimer);
      }
    };
  }, [open, hubUrl, isBackgroundRefreshing, loadQuotaSnapshot]);

  const handleSelectNode = (nodeId: string) => {
    setSelectedNodeId(nodeId);
    persistSelectedNodeId(nodeId);
  };

  async function handleRefresh() {
    setRefreshing(true);
    try {
      if (activeTab === "cli") {
        const cliRes = await fetchFleetCliVersions(hubUrl, { refresh: true });
        setFleetCli(cliRes);
        toast.success("已刷新各节点 CLI 版本状态");
      } else {
        const res = await refreshProviderQuota(hubUrl, { force: true });
        setQuota(res);
        const nodes = extractQuotaNodes(res);
        setSelectedNodeId((prev) => resolveSelectedQuotaNodeId(nodes, prev));
        toast.success("已刷新安全原生 CLI 配额快照");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "刷新失败");
    } finally {
      setRefreshing(false);
    }
  }

  async function handleManualClaudeCheck(nodeId: string) {
    setCheckingClaudeNodeId(nodeId);
    try {
      const res = await refreshProviderQuota(hubUrl, {
        nodeId,
        provider: "claude",
        force: true,
      });
      setQuota((prev) => {
        if (!prev) return res;
        const nextReadings = [...prev.readings];
        for (const incoming of res.readings) {
          const idx = nextReadings.findIndex(
            (r) => r.nodeId === incoming.nodeId && r.provider === incoming.provider,
          );
          if (idx >= 0) nextReadings[idx] = incoming;
          else nextReadings.push(incoming);
        }
        return { ...prev, generatedAt: res.generatedAt, policy: res.policy, readings: nextReadings };
      });
      toast.success("已完成 Claude 手动配额查询");
    } catch (err) {
      if (err instanceof HubApiError && err.status === 403) {
        toast.warning("请先在「系统设置 → 高级」中开启 Claude 手动 OAuth 配额查询。");
      } else {
        toast.error(err instanceof Error ? err.message : "Claude 配额查询失败");
      }
    } finally {
      setCheckingClaudeNodeId(null);
    }
  }

  async function handleUpdateCli(
    nodeId: string,
    entry: CliVersionEntry,
    forceIfBusy = false,
  ): Promise<boolean> {
    const key = `${nodeId}::${entry.id}`;
    setUpdatingKeys((prev) => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
    setBusyPrompts((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });
    setUpdateErrors((prev) => {
      if (!(key in prev)) return prev;
      const { [key]: _, ...rest } = prev;
      return rest;
    });

    try {
      const res = await updateNodeCli(hubUrl, nodeId, { cli: entry.id, forceIfBusy });
      if (res.ok) {
        setFleetCli((prev) => applyCliUpdateSuccessToFleet(prev, nodeId, entry.id, res.newVersion));
        toast.success(
          `${entry.displayName} 更新完成：${res.previousVersion ?? "?"} → ${res.newVersion ?? entry.latestVersion ?? "最新"}`,
        );
        // Authoritative refresh from Hub after update (bypasses stale caches)
        void fetchFleetCliVersions(hubUrl, { refresh: true })
          .then((fresh) => setFleetCli(fresh))
          .catch(() => undefined);
        return true;
      }
      const errMsg = res.error || `${entry.displayName} 更新失败`;
      setUpdateErrors((prev) => ({ ...prev, [key]: errMsg }));
      toast.error(errMsg);
      void fetchFleetCliVersions(hubUrl, { refresh: true })
        .then((fresh) => setFleetCli(fresh))
        .catch(() => undefined);
      return false;
    } catch (err) {
      if (err instanceof HubApiError && err.status === 409 && err.code === "PROVIDER_BUSY") {
        setBusyPrompts((prev) => ({ ...prev, [key]: err.message }));
        return false;
      }
      const errMsg = err instanceof Error ? err.message : "CLI 更新失败";
      setUpdateErrors((prev) => ({ ...prev, [key]: errMsg }));
      toast.error(errMsg);
      void fetchFleetCliVersions(hubUrl, { refresh: true })
        .then((fresh) => setFleetCli(fresh))
        .catch(() => undefined);
      return false;
    } finally {
      setUpdatingKeys((prev) => {
        const next = new Set(prev);
        next.delete(key);
        return next;
      });
    }
  }

  async function handleUpdateAllClis() {
    const runnable = collectOutdatedCliItems(fleetCli).filter(
      (item) => item.entry.updatePlan?.runnable === true && item.entry.writable,
    );
    if (runnable.length === 0) return;

    setUpdatingAll(true);
    try {
      // Group by nodeId so updates on different nodes run in parallel while same-node package
      // managers (e.g. Homebrew) run sequentially without lock contention.
      const byNode = new Map<string, OutdatedCliItem[]>();
      for (const item of runnable) {
        const list = byNode.get(item.nodeId) ?? [];
        list.push(item);
        byNode.set(item.nodeId, list);
      }
      await Promise.all(
        [...byNode.values()].map(async (nodeItems) => {
          for (const item of nodeItems) {
            await handleUpdateCli(item.nodeId, item.entry, false);
          }
        }),
      );
    } finally {
      setUpdatingAll(false);
    }
  }

  async function handleCopyCommand(key: string, command: string) {
    const ok = await copyTextToClipboard(command);
    if (ok) {
      setCopiedKey(key);
      toast.success(`已复制更新命令：${command}`);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1600);
    } else {
      toast.error("复制失败，请手动复制");
    }
  }

  const outdatedCliCount = fleetCli?.totalOutdated ?? 0;
  const triggerSummary = summarizeQuotaTriggerStatus(quota, outdatedCliCount);

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        {compact ? (
          <button
            type="button"
            className="nous-icon-btn"
            data-testid="quota-popover-trigger"
            style={{ width: 30, height: 30, position: "relative" }}
            title={triggerSummary.tooltip}
            aria-label="Provider 配额与 CLI 状态"
          >
            <Gauge size={14} />
            {triggerSummary.level !== "normal" && (
              <span
                style={{
                  position: "absolute",
                  top: 4,
                  right: 4,
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background:
                    triggerSummary.level === "danger"
                      ? "var(--status-danger)"
                      : "var(--status-warn)",
                }}
              />
            )}
          </button>
        ) : (
          <button
            type="button"
            className="nous-icon-btn"
            data-testid="quota-popover-trigger"
            style={{ position: "relative" }}
            title={triggerSummary.tooltip}
            aria-label="Provider 配额与 CLI 状态"
          >
            <Gauge size={14} />
            {triggerSummary.level !== "normal" && (
              <span
                style={{
                  position: "absolute",
                  top: 3,
                  right: 3,
                  width: 6,
                  height: 6,
                  borderRadius: 999,
                  background:
                    triggerSummary.level === "danger"
                      ? "var(--status-danger)"
                      : "var(--status-warn)",
                }}
              />
            )}
          </button>
        )}
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          data-testid="quota-popover-content"
          className="radix-menu nous-popover"
          side="top"
          sideOffset={8}
          align="start"
          collisionPadding={{ top: 42, right: 12, bottom: 12, left: 12 }}
          style={{
            width: "min(400px, calc(100vw - 24px))",
            maxHeight: "min(var(--radix-popover-content-available-height, 560px), calc(var(--nous-vh, 100vh) - 54px))",
            display: "flex",
            flexDirection: "column",
            padding: 0,
            overflow: "hidden",
          }}
        >
          {open && (<Suspense fallback={null}><LazyProviderQuotaPopoverPanel
            activeTab={activeTab}
            onChangeTab={setActiveTab}
            quota={quota}
            fleetCli={fleetCli}
            selectedNodeId={selectedNodeId}
            onSelectNode={handleSelectNode}
            loading={quotaLoading}
            cliLoading={cliLoading}
            refreshing={refreshing}
            backgroundRefreshing={isBackgroundRefreshing}
            loadError={loadError}
            checkingClaudeNodeId={checkingClaudeNodeId}
            updatingKeys={updatingKeys}
            updatingAll={updatingAll}
            busyPrompts={busyPrompts}
            updateErrors={updateErrors}
            copiedKey={copiedKey}
            upToDateExpanded={upToDateExpanded}
            onToggleUpToDate={() => setUpToDateExpanded((prev) => !prev)}
            onRefresh={() => void handleRefresh()}
            onManualClaudeCheck={(nodeId) => void handleManualClaudeCheck(nodeId)}
            onUpdateCli={(nodeId, entry, forceIfBusy) =>
              void handleUpdateCli(nodeId, entry, Boolean(forceIfBusy))
            }
            onDismissBusyPrompt={(key) =>
              setBusyPrompts((prev) => {
                const { [key]: _, ...rest } = prev;
                return rest;
              })
            }
            onUpdateAllClis={() => void handleUpdateAllClis()}
            onCopyCommand={(key, command) => void handleCopyCommand(key, command)}
            onNavigateNodes={
              onNavigateNodes
                ? () => {
                    setOpen(false);
                    onNavigateNodes();
                  }
                : undefined
            }
            onNavigateSettings={
              onNavigateSettings
                ? () => {
                    setOpen(false);
                    onNavigateSettings();
                  }
                : undefined
            }
          /></Suspense>)}
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
