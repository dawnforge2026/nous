import { useCallback, useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  FlaskConical,
  Loader2,
  RefreshCw,
  Search,
  ShieldAlert,
  ShieldBan,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import {
  fetchApprovalGrants,
  hubFetch,
  revokeApprovalGrant,
  simulateBotPolicy,
  type ApprovalGrantRecord,
  type ApprovalGrantScopeKind,
  type BotSummary,
  type PolicySimulationResult,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";
import { formatGrantTtlLabel } from "./inspector/ActiveApprovalGrantsCard.js";

export interface SecurityGovernancePanelProps {
  hubUrl: string;
  bots?: BotSummary[];
  /** Optional initial snapshots for deterministic SSR / unit tests. */
  initialGrants?: ApprovalGrantRecord[];
  initialSimulation?: PolicySimulationResult | null;
}

const SIM_PRESETS: ReadonlyArray<{
  label: string;
  toolName: string;
  command?: string;
  filePath?: string;
}> = [
  { label: "git push main", toolName: "run_command", command: "git push origin main" },
  { label: "git push feat", toolName: "run_command", command: "git push origin feat/demo" },
  { label: "rm -rf ./dist", toolName: "run_command", command: "rm -rf ./dist" },
  { label: "nous_channel_send", toolName: "nous_channel_send" },
  { label: "write_file .env", toolName: "write_file", filePath: ".env" },
];

export function filterApprovalGrantsList(
  grants: readonly ApprovalGrantRecord[],
  opts: { scopeKind: ApprovalGrantScopeKind | "all"; botId: string; query: string },
): ApprovalGrantRecord[] {
  const q = opts.query.trim().toLowerCase();
  return grants.filter((g) => {
    if (opts.scopeKind !== "all" && g.scopeKind !== opts.scopeKind) return false;
    if (opts.botId) {
      const matchesBot = g.botId === opts.botId || (g.scopeKind === "bot" && g.scopeId === opts.botId);
      if (!matchesBot) return false;
    }
    if (!q) return true;
    return (
      g.matchedRule.toLowerCase().includes(q) ||
      g.targetScope.toLowerCase().includes(q) ||
      g.scopeId.toLowerCase().includes(q) ||
      g.id.toLowerCase().includes(q) ||
      (g.botId ?? "").toLowerCase().includes(q)
    );
  });
}

function formatVerdictMeta(verdict: PolicySimulationResult["verdict"]): {
  label: string;
  badgeClass: string;
  Icon: typeof ShieldCheck;
} {
  if (verdict === "allow") {
    return { label: "放行 Allow", badgeClass: "ui-badge-ok", Icon: CheckCircle2 };
  }
  if (verdict === "ask_l2") {
    return { label: "触发 L2 审批", badgeClass: "ui-badge-warn", Icon: ShieldAlert };
  }
  return { label: "策略拒绝 Deny", badgeClass: "ui-badge-danger", Icon: ShieldBan };
}

export function SecurityGovernancePanel({
  hubUrl,
  bots: botsProp,
  initialGrants,
  initialSimulation = null,
}: SecurityGovernancePanelProps) {
  const confirm = useConfirm();

  const [fetchedBots, setFetchedBots] = useState<BotSummary[]>([]);
  const bots = botsProp && botsProp.length > 0 ? botsProp : fetchedBots;
  const botNameById = useMemo(() => {
    const m = new Map<string, string>();
    for (const b of bots) m.set(b.id, b.name);
    return m;
  }, [bots]);

  const [grants, setGrants] = useState<ApprovalGrantRecord[]>(() => initialGrants ?? []);
  const [grantsLoading, setGrantsLoading] = useState(false);
  const [scopeFilter, setScopeFilter] = useState<ApprovalGrantScopeKind | "all">("all");
  const [botFilter, setBotFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState<string>("");
  const [revokingId, setRevokingId] = useState<string | null>(null);
  const [bulkRevoking, setBulkRevoking] = useState(false);

  // Live Policy Simulator state
  const [simBotId, setSimBotId] = useState<string>(() => bots[0]?.id ?? "");
  const [simToolName, setSimToolName] = useState<string>("run_command");
  const [simCommand, setSimCommand] = useState<string>("");
  const [simFilePath, setSimFilePath] = useState<string>("");
  const [simSessionId, setSimSessionId] = useState<string>("");
  const [simPermOverride, setSimPermOverride] = useState<"" | "L0" | "L1" | "L2">("");
  const [simBusy, setSimBusy] = useState(false);
  const [simResult, setSimResult] = useState<PolicySimulationResult | null>(initialSimulation);

  useEffect(() => {
    if (!simBotId && bots.length > 0) {
      setSimBotId(bots[0]!.id);
    }
  }, [bots, simBotId]);

  const loadGrants = useCallback(
    async (signal?: AbortSignal) => {
      if (!hubUrl) return;
      setGrantsLoading(true);
      try {
        const res = await fetchApprovalGrants(hubUrl, { signal });
        if (!signal?.aborted) {
          setGrants(Array.isArray(res?.grants) ? res.grants : []);
        }
      } catch {
        // Ignore transient errors
      } finally {
        if (!signal?.aborted) setGrantsLoading(false);
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    if (!hubUrl || initialGrants !== undefined) return;
    setGrants([]);
    setFetchedBots([]);
    setSimResult(null);
    const ctrl = new AbortController();
    void loadGrants(ctrl.signal);
    if (!botsProp || botsProp.length === 0) {
      void hubFetch<{ bots: BotSummary[] }>(hubUrl, "/api/v1/bots", { signal: ctrl.signal })
        .then((res) => {
          if (!ctrl.signal.aborted) {
            setFetchedBots(Array.isArray(res?.bots) ? res.bots : []);
          }
        })
        .catch(() => undefined);
    }
    return () => ctrl.abort();
  }, [hubUrl, botsProp, initialGrants, loadGrants]);

  const filteredGrants = useMemo(
    () =>
      filterApprovalGrantsList(grants, {
        scopeKind: scopeFilter,
        botId: botFilter,
        query: searchQuery,
      }),
    [grants, scopeFilter, botFilter, searchQuery],
  );

  async function handleRevokeGrant(grant: ApprovalGrantRecord) {
    setRevokingId(grant.id);
    try {
      await revokeApprovalGrant(hubUrl, grant.id);
      setGrants((prev) => prev.filter((g) => g.id !== grant.id));
      toast.success(`已撤销授权「${grant.matchedRule}」`);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "撤销授权失败");
    } finally {
      setRevokingId(null);
    }
  }

  async function handleBulkRevokeFiltered() {
    if (filteredGrants.length === 0 || bulkRevoking) return;
    const scopeLabel = botFilter
      ? `Bot「${botNameById.get(botFilter) ?? botFilter}」`
      : scopeFilter !== "all"
        ? `作用域 ${scopeFilter}`
        : "当前筛选结果";
    const ok = await confirm({
      title: `批量撤销 ${filteredGrants.length} 条 L2 授权？`,
      description: `将立即撤销${scopeLabel}下的全部 ${filteredGrants.length} 条生效授权，后续匹配的高危操作将重新要求人工审批。`,
      confirmLabel: `确认撤销 (${filteredGrants.length})`,
      variant: "danger",
    });
    if (!ok) return;

    setBulkRevoking(true);
    try {
      const results = await Promise.allSettled(
        filteredGrants.map((g) => revokeApprovalGrant(hubUrl, g.id).then(() => g.id)),
      );
      const revokedIds = new Set<string>();
      for (const r of results) {
        if (r.status === "fulfilled") revokedIds.add(r.value);
      }
      setGrants((prev) => prev.filter((g) => !revokedIds.has(g.id)));
      const failedCount = results.length - revokedIds.size;
      if (failedCount === 0) {
        toast.success(`已批量撤销 ${revokedIds.size} 条 L2 授权`);
      } else {
        toast.warning(`已撤销 ${revokedIds.size} 条授权，另有 ${failedCount} 条失败`);
      }
    } finally {
      setBulkRevoking(false);
    }
  }

  async function handleRunSimulation(e: React.FormEvent) {
    e.preventDefault();
    const targetBotId = simBotId.trim() || bots[0]?.id || "";
    const tool = simToolName.trim();
    if (!targetBotId) {
      toast.error("请先选择一个 Bot");
      return;
    }
    if (!tool) {
      toast.error("请输入待模拟的工具名称");
      return;
    }
    setSimBusy(true);
    try {
      const res = await simulateBotPolicy(hubUrl, targetBotId, {
        toolName: tool,
        ...(simCommand.trim() ? { command: simCommand.trim() } : {}),
        ...(simFilePath.trim() ? { filePath: simFilePath.trim() } : {}),
        ...(simSessionId.trim() ? { sessionId: simSessionId.trim() } : {}),
        ...(simPermOverride ? { permissionLevel: simPermOverride } : {}),
      });
      setSimResult(res);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "策略模拟评估失败");
    } finally {
      setSimBusy(false);
    }
  }

  const verdictMeta = simResult ? formatVerdictMeta(simResult.verdict) : null;

  return (
    <section
      data-testid="security-governance-panel"
      className="v2-settings-card"
      style={{ display: "flex", flexDirection: "column", gap: 16 }}
    >
      {/* Part A: Global Active Approval Grants Manager */}
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 8,
            flexWrap: "wrap",
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
            <ShieldCheck size={15} color="var(--accent-primary)" />
            <span>L2 安全中心 · 常驻审批授权 (Approval Grants)</span>
            <span className="ui-badge mono" data-testid="global-grants-count">
              {filteredGrants.length} / {grants.length}
            </span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
            {filteredGrants.length > 0 && (
              <button
                type="button"
                data-testid="bulk-revoke-grants-btn"
                className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                disabled={bulkRevoking}
                onClick={() => void handleBulkRevokeFiltered()}
              >
                {bulkRevoking ? <Loader2 size={12} className="animate-spin" /> : <Trash2 size={12} />}
                <span>批量撤销 ({filteredGrants.length})</span>
              </button>
            )}
            <button
              type="button"
              data-testid="refresh-grants-btn"
              className="ui-btn ui-btn-xs"
              disabled={grantsLoading}
              onClick={() => void loadGrants()}
            >
              {grantsLoading ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              <span>刷新</span>
            </button>
          </div>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
          集中审计并即时吊销全 Hub 生效的 Soft L2 放行授权（Hard L2 高危规则永不允许持久化授权）。
        </div>

        {/* Filter Bar */}
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          <select
            aria-label="按作用域筛选授权"
            data-testid="grants-scope-filter"
            className="ui-select"
            style={{ height: 30, fontSize: 12, minWidth: 120 }}
            value={scopeFilter}
            onChange={(e) => setScopeFilter(e.target.value as ApprovalGrantScopeKind | "all")}
          >
            <option value="all">全部作用域</option>
            <option value="lane">lane（会话线）</option>
            <option value="tree">tree（任务树）</option>
            <option value="bot">bot（Bot 级）</option>
          </select>

          <select
            aria-label="按 Bot 筛选授权"
            data-testid="grants-bot-filter"
            className="ui-select"
            style={{ height: 30, fontSize: 12, minWidth: 140 }}
            value={botFilter}
            onChange={(e) => setBotFilter(e.target.value)}
          >
            <option value="">全部 Bot</option>
            {bots.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name}
              </option>
            ))}
          </select>

          <div style={{ position: "relative", flex: "1 1 180px", minWidth: 160 }}>
            <Search
              size={12}
              style={{
                position: "absolute",
                left: 8,
                top: "50%",
                transform: "translateY(-50%)",
                color: "var(--text-muted)",
                pointerEvents: "none",
              }}
            />
            <input
              type="text"
              data-testid="grants-search-input"
              aria-label="搜索规则或目标范围"
              className="ui-input"
              style={{ height: 30, fontSize: 12, paddingLeft: 26, width: "100%" }}
              placeholder="搜索规则 / targetScope / scopeId..."
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
            />
          </div>
        </div>

        {filteredGrants.length === 0 ? (
          <div
            data-testid="global-grants-empty"
            style={{
              fontSize: 12,
              color: "var(--text-muted)",
              padding: "10px 12px",
              borderRadius: "var(--radius-sm)",
              border: "1px dashed var(--border-hairline)",
            }}
          >
            {grants.length === 0
              ? "当前 Hub 暂无生效的常驻 L2 授权。"
              : "没有符合当前筛选条件的授权记录。"}
          </div>
        ) : (
          <div
            data-testid="global-grants-table"
            style={{ display: "flex", flexDirection: "column", gap: 6 }}
          >
            {filteredGrants.map((grant) => {
              const botLabel = grant.botId
                ? (botNameById.get(grant.botId) ?? grant.botId)
                : grant.scopeKind === "bot"
                  ? (botNameById.get(grant.scopeId) ?? grant.scopeId)
                  : "—";
              return (
                <div
                  key={grant.id}
                  data-testid={`global-grant-row-${grant.id}`}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "8px 10px",
                    borderRadius: "var(--radius-sm)",
                    border: "1px solid var(--border-hairline)",
                    background: "var(--bg-subtle)",
                    fontSize: 12,
                    flexWrap: "wrap",
                  }}
                >
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0, flex: 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                      <code className="mono" style={{ fontWeight: 650 }}>
                        {grant.matchedRule}
                      </code>
                      <span className="ui-badge mono">{grant.scopeKind}</span>
                      <span className="ui-badge mono" title="targetScope">
                        {grant.targetScope}
                      </span>
                      <span style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                        Bot: {botLabel}
                      </span>
                    </div>
                    <div style={{ fontSize: 11, color: "var(--text-muted)", wordBreak: "break-all" }}>
                      作用域 ID: <code className="mono">{grant.scopeId}</code> · 授权人:{" "}
                      {grant.grantedBy} · {formatGrantTtlLabel(grant.expiresAt)}
                    </div>
                  </div>
                  <button
                    type="button"
                    data-testid={`revoke-global-grant-btn-${grant.id}`}
                    className="ui-btn ui-btn-danger-ghost ui-btn-xs"
                    disabled={revokingId === grant.id}
                    onClick={() => void handleRevokeGrant(grant)}
                  >
                    {revokingId === grant.id ? (
                      <Loader2 size={12} className="animate-spin" />
                    ) : (
                      <Trash2 size={12} />
                    )}
                    <span>撤销</span>
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Part B: Interactive Policy Simulator */}
      <div
        data-testid="policy-simulator-section"
        style={{
          borderTop: "1px solid var(--border-hairline)",
          paddingTop: 14,
          display: "flex",
          flexDirection: "column",
          gap: 10,
        }}
      >
        <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650, fontSize: 14 }}>
            <FlaskConical size={15} color="var(--accent-primary)" />
            <span>实时策略模拟器 (Policy Simulator)</span>
            <span className="ui-badge">纯只读 · 零副作用</span>
          </div>
          <div style={{ display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
            {SIM_PRESETS.map((preset) => (
              <button
                key={preset.label}
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ fontSize: 11, height: 22 }}
                onClick={() => {
                  setSimToolName(preset.toolName);
                  setSimCommand(preset.command ?? "");
                  setSimFilePath(preset.filePath ?? "");
                }}
              >
                {preset.label}
              </button>
            ))}
          </div>
        </div>

        <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.5 }}>
          在不真正执行工具的前提下，按优先级依次模拟评估 Bot 权限等级、声明式 <code className="mono">INVARIANTS.md</code> 守卫、Lifecycle Hooks、自定义审批规则与生效授权。
        </div>

        <form
          onSubmit={(e) => void handleRunSimulation(e)}
          style={{ display: "flex", flexDirection: "column", gap: 8 }}
        >
          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))",
              gap: 8,
            }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>目标 Bot</span>
              <select
                data-testid="policy-sim-bot-select"
                className="ui-select"
                style={{ height: 32, fontSize: 12 }}
                value={simBotId}
                onChange={(e) => setSimBotId(e.target.value)}
              >
                {bots.length === 0 && <option value="">暂无可用 Bot</option>}
                {bots.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name} ({b.permissionPolicy} / {b.acpPermissionPolicy ?? "auto_l1"})
                  </option>
                ))}
              </select>
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>工具名称 (toolName)</span>
              <input
                data-testid="policy-sim-tool-input"
                className="ui-input mono"
                style={{ height: 32, fontSize: 12 }}
                placeholder="例如 run_command / write_file / nous_channel_send"
                value={simToolName}
                onChange={(e) => setSimToolName(e.target.value)}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>权限假设 (可选)</span>
              <select
                data-testid="policy-sim-level-select"
                className="ui-select"
                style={{ height: 32, fontSize: 12 }}
                value={simPermOverride}
                onChange={(e) => setSimPermOverride(e.target.value as "" | "L0" | "L1" | "L2")}
              >
                <option value="">沿用 Bot 默认策略</option>
                <option value="L0">强制按 L0 (只读) 模拟</option>
                <option value="L1">强制按 L1 (读写+L2审批) 模拟</option>
                <option value="L2">强制按 L2 模拟</option>
              </select>
            </label>
          </div>

          <div
            style={{
              display: "grid",
              gridTemplateColumns: "repeat(auto-fit, minmax(200px, 1fr))",
              gap: 8,
            }}
          >
            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>Shell 命令 (可选)</span>
              <input
                data-testid="policy-sim-command-input"
                className="ui-input mono"
                style={{ height: 32, fontSize: 12 }}
                placeholder="例如 git push origin main 或 rm -rf ./dist"
                value={simCommand}
                onChange={(e) => setSimCommand(e.target.value)}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>目标文件路径 (可选)</span>
              <input
                data-testid="policy-sim-path-input"
                className="ui-input mono"
                style={{ height: 32, fontSize: 12 }}
                placeholder="例如 .env 或 /etc/hosts"
                value={simFilePath}
                onChange={(e) => setSimFilePath(e.target.value)}
              />
            </label>

            <label style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11.5 }}>
              <span style={{ color: "var(--text-secondary)" }}>会话 ID (可选，用于匹配 lane/tree 授权)</span>
              <input
                data-testid="policy-sim-session-input"
                className="ui-input mono"
                style={{ height: 32, fontSize: 12 }}
                placeholder="sess_..."
                value={simSessionId}
                onChange={(e) => setSimSessionId(e.target.value)}
              />
            </label>
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <button
              type="submit"
              data-testid="policy-sim-submit-btn"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={simBusy || !simBotId || !simToolName.trim()}
            >
              {simBusy ? <Loader2 size={13} className="animate-spin" /> : <FlaskConical size={13} />}
              <span>模拟评估</span>
            </button>
          </div>
        </form>

        {simResult && verdictMeta && (
          <div
            data-testid="policy-sim-result"
            data-verdict={simResult.verdict}
            style={{
              padding: "10px 12px",
              borderRadius: "var(--radius-sm)",
              border: "1px solid var(--border-strong)",
              background: "var(--bg-subtle)",
              display: "flex",
              flexDirection: "column",
              gap: 8,
              fontSize: 12,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span
                data-testid="policy-sim-verdict-badge"
                className={`ui-badge ${verdictMeta.badgeClass}`}
                style={{ fontWeight: 650, display: "inline-flex", alignItems: "center", gap: 4 }}
              >
                <verdictMeta.Icon size={12} />
                <span>{verdictMeta.label}</span>
              </span>
              <span className="ui-badge mono" data-testid="policy-sim-winning-layer">
                命中层级: {simResult.winningLayer}
              </span>
              <span className="ui-badge mono">有效级别: {simResult.effectiveLevel}</span>
            </div>

            <div data-testid="policy-sim-reason" style={{ color: "var(--text-primary)", lineHeight: 1.5 }}>
              {simResult.reason}
            </div>

            {simResult.matchedGrant && (
              <div
                data-testid="policy-sim-matched-grant"
                style={{ fontSize: 11.5, color: "var(--text-secondary)" }}
              >
                命中常驻授权：<code className="mono">{simResult.matchedGrant.id}</code> (
                {simResult.matchedGrant.scopeKind} · {simResult.matchedGrant.matchedRule} ·{" "}
                {simResult.matchedGrant.targetScope})
              </div>
            )}

            {simResult.matchedRules.length > 0 && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)" }}>
                  规则评估轨迹 ({simResult.matchedRules.length})
                </div>
                {simResult.matchedRules.map((rule, idx) => (
                  <div
                    key={`${rule.layer}:${rule.ruleId}:${idx}`}
                    style={{
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                      display: "flex",
                      alignItems: "baseline",
                      gap: 6,
                      flexWrap: "wrap",
                    }}
                  >
                    <span className="ui-badge mono" style={{ fontSize: 10 }}>
                      {rule.layer}
                    </span>
                    <code className="mono" style={{ fontSize: 11 }}>
                      {rule.ruleId}
                    </code>
                    <span>— {rule.detail}</span>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
