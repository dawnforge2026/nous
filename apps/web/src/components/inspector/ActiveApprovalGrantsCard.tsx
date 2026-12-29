import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { Loader2, RefreshCw, ShieldCheck, Trash2 } from "lucide-react";
import {
  fetchApprovalGrants,
  revokeApprovalGrant,
  type ApprovalGrantRecord,
  type ApprovalGrantScopeKind,
} from "../../lib/api.js";

export function formatGrantScopeLabel(scopeKind: ApprovalGrantScopeKind): string {
  if (scopeKind === "lane") return "当前会话线 (lane)";
  if (scopeKind === "tree") return "任务树 (tree)";
  return "Bot 级 (bot)";
}

export function formatGrantTtlLabel(expiresAt?: number | null, now = Date.now()): string {
  if (!expiresAt) return "持久化（手动撤销前有效）";
  const remainingMs = expiresAt - now;
  if (remainingMs <= 0) return "已过期";
  const mins = Math.ceil(remainingMs / 60_000);
  if (mins < 60) return `剩余 ${mins} 分钟`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  if (hours < 24) return remMins > 0 ? `剩余 ${hours}h ${remMins}m` : `剩余 ${hours} 小时`;
  const days = Math.floor(hours / 24);
  return `剩余 ${days} 天`;
}

export interface ActiveApprovalGrantsCardProps {
  active: boolean;
  hubUrl: string;
  sessionId: string;
  /** Optional initial grants for deterministic SSR / unit tests. */
  initialGrants?: ApprovalGrantRecord[];
  onRevoked?: (grantId: string) => void;
}

export function ActiveApprovalGrantsCard({
  active,
  hubUrl,
  sessionId,
  initialGrants,
  onRevoked,
}: ActiveApprovalGrantsCardProps) {
  const [grants, setGrants] = useState<ApprovalGrantRecord[]>(() => initialGrants ?? []);
  const [loading, setLoading] = useState(false);
  const [revokingId, setRevokingId] = useState<string | null>(null);

  const loadGrants = useCallback(
    async (signal?: AbortSignal) => {
      if (!hubUrl || !sessionId) return;
      setLoading(true);
      try {
        const res = await fetchApprovalGrants(hubUrl, { sessionId, signal });
        if (!signal?.aborted) {
          setGrants(res.grants ?? []);
        }
      } catch {
        // Ignore transient errors on older Hubs or aborted requests
      } finally {
        if (!signal?.aborted) setLoading(false);
      }
    },
    [hubUrl, sessionId],
  );

  useEffect(() => {
    if (!active || !hubUrl || !sessionId || initialGrants !== undefined) return;
    const ctrl = new AbortController();
    void loadGrants(ctrl.signal);
    return () => ctrl.abort();
  }, [active, hubUrl, sessionId, initialGrants, loadGrants]);

  async function handleRevoke(grant: ApprovalGrantRecord) {
    if (revokingId) return;
    setRevokingId(grant.id);
    try {
      await revokeApprovalGrant(hubUrl, grant.id);
      setGrants((prev) => prev.filter((g) => g.id !== grant.id));
      toast.success(`已撤销 L2 授权「${grant.matchedRule}」`);
      onRevoked?.(grant.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "撤销 L2 授权失败");
    } finally {
      setRevokingId(null);
    }
  }

  return (
    <div className="v2-info-card" data-testid="active-approval-grants-card">
      <div className="v2-info-row">
        <span
          style={{
            fontWeight: 650,
            color: "var(--text-primary)",
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
          }}
        >
          <ShieldCheck size={13} color="var(--accent-primary)" />
          <span>当前生效 L2 授权</span>
          <span className="ui-badge mono" data-testid="active-approval-grants-count">
            {grants.length}
          </span>
        </span>
        <button
          type="button"
          className="ui-btn ui-btn-ghost ui-btn-xs"
          disabled={loading}
          aria-label="刷新当前会话 L2 授权"
          onClick={() => void loadGrants()}
        >
          {loading ? <Loader2 size={11} className="animate-spin" /> : <RefreshCw size={11} />}
        </button>
      </div>

      {grants.length === 0 ? (
        <div
          data-testid="active-approval-grants-empty"
          style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.5 }}
        >
          当前会话无常驻 Soft L2 放行授权；所有高危操作均需逐次审批。
        </div>
      ) : (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          {grants.map((grant) => (
            <div
              key={grant.id}
              data-testid={`session-grant-row-${grant.id}`}
              style={{
                display: "flex",
                alignItems: "flex-start",
                justifyContent: "space-between",
                gap: 8,
                padding: "7px 8px",
                borderRadius: "var(--radius-sm)",
                border: "1px solid var(--border-hairline)",
                background: "var(--bg-subtle)",
                fontSize: 11.5,
              }}
            >
              <div style={{ minWidth: 0, display: "flex", flexDirection: "column", gap: 3 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
                  <code className="mono" style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                    {grant.matchedRule}
                  </code>
                  <span className="ui-badge mono" style={{ fontSize: 10 }}>
                    {grant.scopeKind}
                  </span>
                </div>
                <div style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                  目标：<code className="mono">{grant.targetScope}</code> ·{" "}
                  {formatGrantTtlLabel(grant.expiresAt)}
                </div>
              </div>
              <button
                type="button"
                data-testid={`revoke-session-grant-btn-${grant.id}`}
                className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                style={{ flexShrink: 0 }}
                disabled={revokingId === grant.id}
                onClick={() => void handleRevoke(grant)}
              >
                {revokingId === grant.id ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <Trash2 size={11} />
                )}
                <span>撤销</span>
              </button>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
