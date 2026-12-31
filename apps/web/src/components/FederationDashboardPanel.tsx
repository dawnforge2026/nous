import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ArrowUpRight,
  Bot,
  ExternalLink,
  GitBranch,
  Globe,
  Loader2,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import {
  fetchFederationOverview,
  type ExternalDelegationStatus,
  type FederationOverviewResponse,
  type SanitizedExternalDelegation,
} from "../lib/api.js";
import { formatRelativeTime } from "../lib/rollover-chains.js";

export type FederationStatusFilter = "all" | "active" | "completed" | "failed";

export const FEDERATION_STATUS_FILTERS: ReadonlyArray<{
  id: FederationStatusFilter;
  label: string;
}> = [
  { id: "all", label: "全部" },
  { id: "active", label: "运行中" },
  { id: "completed", label: "已完成" },
  { id: "failed", label: "失败" },
];

export function isSafeExternalHttpUrl(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    if (parsed.username || parsed.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function filterFederationDelegations(
  delegations: readonly SanitizedExternalDelegation[],
  filter: FederationStatusFilter,
): SanitizedExternalDelegation[] {
  if (filter === "all") return [...delegations];
  if (filter === "active") {
    return delegations.filter((d) => d.status === "running" || d.status === "pending");
  }
  if (filter === "completed") {
    return delegations.filter((d) => d.status === "completed");
  }
  return delegations.filter((d) => d.status === "failed");
}

export function formatFederationDelegationStatus(status: ExternalDelegationStatus): {
  label: string;
  badgeClass: string;
  dotClass: "running" | "online" | "danger" | "warn" | "offline";
} {
  if (status === "running") {
    return { label: "运行中", badgeClass: "ui-badge-info", dotClass: "running" };
  }
  if (status === "pending") {
    return { label: "排队中", badgeClass: "ui-badge-warn", dotClass: "warn" };
  }
  if (status === "completed") {
    return { label: "已完成", badgeClass: "ui-badge-ok", dotClass: "online" };
  }
  if (status === "failed") {
    return { label: "失败", badgeClass: "ui-badge-danger", dotClass: "danger" };
  }
  return { label: "已取消", badgeClass: "", dotClass: "offline" };
}

export interface FederationDashboardPanelProps {
  hubUrl: string;
  /** Optional callback to navigate directly to the local parent session of a federated delegation. */
  onOpenSession?: (sessionId: string) => void;
  /** Optional preloaded overview snapshot (used for SSR/unit tests and immediate hydration). */
  initialOverview?: FederationOverviewResponse | null;
  /** Layout variant for Observatory vs Settings -> Hub embedding. */
  variant?: "observatory" | "settings";
}

export const FederationDashboardPanel = memo(function FederationDashboardPanel({
  hubUrl,
  onOpenSession,
  initialOverview,
  variant = "observatory",
}: FederationDashboardPanelProps) {
  const [overview, setOverview] = useState<FederationOverviewResponse | null>(
    () => initialOverview ?? null,
  );
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [statusFilter, setStatusFilter] = useState<FederationStatusFilter>("all");

  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const prevHubUrlRef = useRef(hubUrl);
  const reqCtrlRef = useRef<AbortController | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (initialOverview !== undefined) {
      setOverview(initialOverview);
    }
  }, [initialOverview]);

  // Clear Hub-scoped federation overview & error immediately on Hub switch (when not controlled via initialOverview)
  useEffect(() => {
    if (prevHubUrlRef.current === hubUrl) return;
    prevHubUrlRef.current = hubUrl;
    reqCtrlRef.current?.abort();
    reqCtrlRef.current = null;
    reqSeqRef.current += 1;
    if (initialOverview === undefined) {
      setOverview(null);
      setError(null);
      setLoading(false);
    }
  }, [hubUrl, initialOverview]);

  useEffect(() => {
    return () => {
      reqCtrlRef.current?.abort();
    };
  }, []);

  const loadOverview = useCallback(
    async (externalSignal?: AbortSignal) => {
      const targetHubUrl = hubUrl;
      if (!targetHubUrl) return;
      reqCtrlRef.current?.abort();
      const ctrl = new AbortController();
      reqCtrlRef.current = ctrl;
      const onExternalAbort = () => ctrl.abort();
      if (externalSignal) {
        if (externalSignal.aborted) {
          ctrl.abort();
          return;
        }
        externalSignal.addEventListener("abort", onExternalAbort, { once: true });
      }
      const seq = ++reqSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await fetchFederationOverview(targetHubUrl, { limit: 50, signal: ctrl.signal });
        if (!ctrl.signal.aborted && seq === reqSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setOverview(res);
        }
      } catch (err) {
        if (!ctrl.signal.aborted && seq === reqSeqRef.current && hubUrlRef.current === targetHubUrl) {
          const msg = err instanceof Error ? err.message : "加载跨 Hub 联邦状态失败";
          setError(msg);
          toast.error(msg);
        }
      } finally {
        externalSignal?.removeEventListener("abort", onExternalAbort);
        if (!ctrl.signal.aborted && seq === reqSeqRef.current && hubUrlRef.current === targetHubUrl) {
          setLoading(false);
        }
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    if (initialOverview !== undefined || !hubUrl) return;
    const ctrl = new AbortController();
    void loadOverview(ctrl.signal);
    return () => ctrl.abort();
  }, [hubUrl, initialOverview, loadOverview]);

  const peers = overview?.peers ?? [];
  const summary = overview?.summary ?? {
    activeCount: 0,
    completedCount: 0,
    failedCount: 0,
    cancelledCount: 0,
    totalCount: 0,
  };
  const delegations = overview?.delegations ?? [];

  const filteredDelegations = useMemo(
    () => filterFederationDelegations(delegations, statusFilter),
    [delegations, statusFilter],
  );

  const filterCounts: Record<FederationStatusFilter, number> = {
    all: summary.totalCount,
    active: summary.activeCount,
    completed: summary.completedCount,
    failed: summary.failedCount,
  };

  return (
    <section
      data-testid="federation-dashboard-panel"
      className={variant === "settings" ? "v2-settings-card" : "v2-obs-card"}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      {/* Header + Summary Counters */}
      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 10,
          flexWrap: "wrap",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <Globe size={15} color="var(--accent-primary)" />
          <h2 style={{ margin: 0, fontSize: 14, fontWeight: 650 }}>跨 Hub 联邦协作</h2>
          <span className="ui-badge mono" style={{ fontVariantNumeric: "tabular-nums" }}>
            {peers.length} 个对端
          </span>
          <span
            className={`ui-badge ${summary.activeCount > 0 ? "ui-badge-info" : ""}`}
            style={{ fontVariantNumeric: "tabular-nums" }}
            data-testid="federation-summary-active"
          >
            运行中 {summary.activeCount}
          </span>
          <span
            className="ui-badge ui-badge-ok"
            style={{ fontVariantNumeric: "tabular-nums" }}
            data-testid="federation-summary-completed"
          >
            已完成 {summary.completedCount}
          </span>
          {summary.failedCount > 0 && (
            <span
              className="ui-badge ui-badge-danger"
              style={{ fontVariantNumeric: "tabular-nums" }}
              data-testid="federation-summary-failed"
            >
              失败 {summary.failedCount}
            </span>
          )}
        </div>

        <button
          type="button"
          className="ui-btn ui-btn-xs"
          disabled={loading || !hubUrl}
          onClick={() => void loadOverview()}
          aria-label="刷新跨 Hub 联邦状态"
        >
          {loading ? <Loader2 size={12} className="nous-spin" /> : <RefreshCw size={12} />}
          <span>刷新</span>
        </button>
      </div>

      <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
        展示当前 Hub 已配置的单向跨 Hub 联邦对端、DLP 出站脱敏门禁状态以及实时/历史委派记录（仅展示脱敏只读元数据，绝不暴露任何凭据或回调密钥）。
      </div>

      {error && (
        <div
          role="alert"
          data-testid="federation-error-banner"
          style={{
            padding: "10px 12px",
            borderRadius: "var(--radius-sm)",
            border: "1px solid var(--status-danger)",
            fontSize: 12,
            color: "var(--status-danger)",
          }}
        >
          {error}
        </div>
      )}

      {/* Peers Grid */}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        <div
          style={{
            fontSize: 12,
            fontWeight: 600,
            color: "var(--text-secondary)",
            display: "flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <Server size={13} />
          <span>已配置联邦对端 ({peers.length})</span>
        </div>

        {loading && !overview ? (
          <div
            data-testid="federation-peers-skeleton"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
              gap: 10,
            }}
          >
            <div className="nous-skeleton" style={{ height: 108, borderRadius: "var(--radius-sm)" }} />
            <div className="nous-skeleton" style={{ height: 108, borderRadius: "var(--radius-sm)" }} />
          </div>
        ) : peers.length === 0 ? (
          <div
            data-testid="federation-peers-empty"
            style={{
              padding: "14px 16px",
              borderRadius: "var(--radius-sm)",
              border: "1px dashed var(--border-strong)",
              background: "var(--bg-subtle)",
              fontSize: 12,
              color: "var(--text-muted)",
              lineHeight: 1.55,
            }}
          >
            尚未配置跨 Hub 联邦对端。可在当前 Profile 配置的{" "}
            <code className="mono">hub.federationPeers</code>{" "}
            中声明单向目标 Hub、白名单 Bot 与 DLP 脱敏规则。
          </div>
        ) : (
          <div
            data-testid="federation-peers-grid"
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 240px), 1fr))",
              gap: 10,
            }}
          >
            {peers.map((peer) => (
              <div
                key={peer.id}
                data-testid={`federation-peer-card-${peer.id}`}
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-sm, 8px)",
                  padding: 12,
                  background: "var(--bg-subtle)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 8,
                  minWidth: 0,
                }}
              >
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                    <strong style={{ fontSize: 13 }}>{peer.label}</strong>
                    <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                      {peer.id}
                    </span>
                    {peer.targetProfile && (
                      <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                        profile: {peer.targetProfile}
                      </span>
                    )}
                  </div>
                  {peer.dlpEnabled ? (
                    <span
                      className="ui-badge ui-badge-ok"
                      data-testid={`federation-peer-dlp-${peer.id}`}
                      style={{ flexShrink: 0 }}
                    >
                      <ShieldCheck size={11} />
                      <span>DLP 脱敏保护已启用</span>
                    </span>
                  ) : (
                    <span
                      className="ui-badge ui-badge-warn"
                      data-testid={`federation-peer-dlp-${peer.id}`}
                      style={{ flexShrink: 0 }}
                    >
                      <ShieldAlert size={11} />
                      <span>DLP 未启用</span>
                    </span>
                  )}
                </div>

                <div
                  className="mono"
                  style={{
                    fontSize: 11,
                    color: "var(--text-muted)",
                    overflow: "hidden",
                    textOverflow: "ellipsis",
                    whiteSpace: "nowrap",
                  }}
                  title={peer.hubUrl ?? peer.relayUrl ?? undefined}
                >
                  {peer.transport === "relay" && peer.relayUrl
                    ? `E2EE Relay · ${peer.relayUrl}`
                    : (peer.hubUrl ?? "")}
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 5, fontSize: 11.5 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>目标 Bot 白名单:</span>
                    {peer.allowedBots.length > 0 ? (
                      peer.allowedBots.map((b) => (
                        <span key={b} className="ui-badge ui-badge-accent mono" style={{ fontSize: 10.5 }}>
                          <Bot size={10} /> {b}
                        </span>
                      ))
                    ) : (
                      <span className="ui-badge" style={{ fontSize: 10.5 }}>
                        不限
                      </span>
                    )}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                    <span style={{ color: "var(--text-muted)", flexShrink: 0 }}>允许发起 Bot:</span>
                    {peer.allowedCallerBots.length > 0 ? (
                      peer.allowedCallerBots.map((b) => (
                        <span key={b} className="ui-badge mono" style={{ fontSize: 10.5 }}>
                          {b}
                        </span>
                      ))
                    ) : (
                      <span className="ui-badge" style={{ fontSize: 10.5 }}>
                        全部本地 Bot
                      </span>
                    )}
                  </div>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Delegations Table / Feed */}
      <div style={{ display: "flex", flexDirection: "column", gap: 10, paddingTop: 4, borderTop: "1px solid var(--border-hairline)" }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <span style={{ fontSize: 12, fontWeight: 600, color: "var(--text-secondary)" }}>
            跨 Hub 委派记录 ({filteredDelegations.length})
          </span>
          <div
            className="nous-segmented"
            role="tablist"
            aria-label="按跨 Hub 委派状态筛选"
            data-testid="federation-status-filter"
          >
            {FEDERATION_STATUS_FILTERS.map((f) => (
              <button
                key={f.id}
                type="button"
                role="tab"
                aria-selected={statusFilter === f.id}
                data-testid={`federation-filter-${f.id}`}
                data-active={statusFilter === f.id}
                className="nous-segmented-item"
                onClick={() => setStatusFilter(f.id)}
              >
                {f.label} ({filterCounts[f.id]})
              </button>
            ))}
          </div>
        </div>

        <div data-testid="federation-delegations-feed" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          {loading && !overview ? (
            <div data-testid="federation-delegations-skeleton" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
              <div className="nous-skeleton" style={{ height: 56, borderRadius: "var(--radius-sm)" }} />
              <div className="nous-skeleton" style={{ height: 56, borderRadius: "var(--radius-sm)" }} />
            </div>
          ) : filteredDelegations.length === 0 ? (
            <div
              data-testid="federation-delegations-empty"
              style={{
                padding: "18px 16px",
                borderRadius: "var(--radius-sm)",
                border: "1px dashed var(--border-hairline)",
                textAlign: "center",
                fontSize: 12,
                color: "var(--text-muted)",
              }}
            >
              {delegations.length === 0
                ? "暂无跨 Hub 联邦委派记录。当 Bot 通过 nous_federation_delegate 向对端派发任务时，将在此实时呈现进度与 PR 交付物。"
                : "当前状态筛选条件下暂无委派记录。"}
            </div>
          ) : (
            filteredDelegations.map((d) => {
              const statusMeta = formatFederationDelegationStatus(d.status);
              const safePrUrl = isSafeExternalHttpUrl(d.prUrl) ? d.prUrl! : null;
              const ts = d.completedAt ?? d.updatedAt ?? d.createdAt;
              return (
                <div
                  key={d.id}
                  data-testid={`federation-delegation-row-${d.id}`}
                  style={{
                    border: "1px solid var(--border-hairline)",
                    borderRadius: "var(--radius-sm, 8px)",
                    padding: "10px 12px",
                    background: "var(--bg-subtle)",
                    display: "flex",
                    flexDirection: "column",
                    gap: 6,
                  }}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 7,
                        minWidth: 0,
                        flexWrap: "wrap",
                      }}
                    >
                      <span className={`status-dot ${statusMeta.dotClass}`} />
                      <strong
                        style={{
                          fontSize: 13,
                          fontWeight: 600,
                          color: "var(--text-primary)",
                        }}
                      >
                        {d.title}
                      </strong>
                      <span className={`ui-badge ${statusMeta.badgeClass}`}>
                        {statusMeta.label}
                      </span>
                      <span className="ui-badge ui-badge-accent">
                        <Globe size={10} />
                        <span>
                          {d.targetHubLabel} / {d.targetBotName}
                        </span>
                      </span>
                      {d.targetProfile && (
                        <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                          {d.targetProfile}
                        </span>
                      )}
                      {d.branchName && (
                        <span className="ui-badge mono" style={{ fontSize: 10.5 }}>
                          <GitBranch size={10} />
                          <span>{d.branchName}</span>
                        </span>
                      )}
                    </div>

                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, flexWrap: "wrap" }}>
                      <span
                        className="ui-badge mono"
                        style={{ fontVariantNumeric: "tabular-nums", fontSize: 10.5 }}
                        title="远端已执行步数"
                      >
                        {d.stepCount} 步
                      </span>
                      <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
                        {formatRelativeTime(ts)}
                      </span>
                      {safePrUrl && (
                        <a
                          href={safePrUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          data-testid={`federation-pr-link-${d.id}`}
                          className="ui-btn ui-btn-xs"
                          style={{ textDecoration: "none" }}
                        >
                          <ExternalLink size={11} />
                          <span>查看 PR</span>
                        </a>
                      )}
                      {onOpenSession && (
                        <button
                          type="button"
                          data-testid={`federation-jump-parent-${d.id}`}
                          className="ui-btn ui-btn-xs"
                          onClick={() => onOpenSession(d.parentSessionId)}
                        >
                          <ArrowUpRight size={12} />
                          <span>定位父会话</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {d.summary && (
                    <div
                      style={{
                        fontSize: 12,
                        color: "var(--text-secondary)",
                        lineHeight: 1.5,
                        display: "-webkit-box",
                        WebkitLineClamp: 2,
                        WebkitBoxOrient: "vertical",
                        overflow: "hidden",
                      }}
                    >
                      {d.summary}
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
});
