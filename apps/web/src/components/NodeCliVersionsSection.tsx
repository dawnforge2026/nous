import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpCircle,
  Check,
  ChevronDown,
  ChevronRight,
  Copy,
  Loader2,
  Package,
  RefreshCw,
} from "lucide-react";
import {
  HubApiError,
  updateNodeCli,
  type CliInstallSource,
  type CliVersionEntry,
  type NodeCliVersionsReport,
} from "../lib/api.js";
import { copyTextToClipboard } from "../lib/platform.js";
import { useConfirm } from "./ConfirmDialog.js";

export function isCopyableCliUpdateCommand(
  plan: CliVersionEntry["updatePlan"] | null | undefined,
): boolean {
  if (!plan?.command?.trim()) return false;
  if (plan.runnable) return true;
  const cmd = plan.command.trim();
  // Exclude descriptive non-shell guidance such as "Upgrade Nous runtime"
  return /^(?:npm|pnpm|yarn|brew|winget|agy|claude|codex|pi)\b/i.test(cmd);
}

export function formatInstallSourceBadge(source: CliInstallSource): string {
  switch (source) {
    case "native":
      return "native";
    case "homebrew_cask":
    case "homebrew_formula":
      return "homebrew";
    case "npm_global":
      return "npm";
    case "winget":
      return "winget";
    case "acp_package":
      return "acp";
    default:
      return "unknown";
  }
}

export function resolveCliEntryStatusMeta(entry: CliVersionEntry): {
  label: string;
  badgeClass: string;
} {
  switch (entry.status) {
    case "up_to_date":
      return { label: "最新", badgeClass: "ui-badge-ok" };
    case "outdated":
      return { label: "可更新", badgeClass: "ui-badge-warn" };
    case "not_installed":
      return { label: "未安装", badgeClass: "" };
    case "error":
      return { label: "探测失败", badgeClass: "ui-badge-danger" };
    default:
      return { label: entry.lookupError ? "离线/未知" : "已安装", badgeClass: "" };
  }
}

export function resolveNodeCliReportFallbackMessage(
  report: NodeCliVersionsReport | undefined,
  online: boolean,
): string | null {
  if (!online || report?.status === "offline") {
    return "节点当前离线，上线后可检查 Agent CLI 版本。";
  }
  if (report?.status === "unsupported_by_node") {
    return "该节点运行的 Node Agent 版本较旧，暂不支持 Agent CLI 版本巡检，请先升级 Node Agent。";
  }
  if (report?.status === "error") {
    return report.error || "CLI 版本巡检失败，请点击重试。";
  }
  return null;
}

export interface NodeCliVersionsSectionProps {
  hubUrl: string;
  nodeId: string;
  nodeDisplayName: string;
  online: boolean;
  report?: NodeCliVersionsReport;
  loading?: boolean;
  onRefreshNode?: (nodeId: string) => Promise<void>;
}

export function NodeCliVersionsSection({
  hubUrl,
  nodeId,
  nodeDisplayName,
  online,
  report,
  loading = false,
  onRefreshNode,
}: NodeCliVersionsSectionProps) {
  const confirm = useConfirm();
  const [expanded, setExpanded] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [updatingClis, setUpdatingClis] = useState<Set<string>>(() => new Set());
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const nodeIdRef = useRef(nodeId);
  nodeIdRef.current = nodeId;

  useEffect(() => {
    setUpdatingClis(new Set());
  }, [hubUrl, nodeId]);

  const installedEntries = (report?.entries ?? []).filter((e) => e.installed);
  const outdatedCount = report?.outdatedCount ?? 0;
  const fallbackMessage = resolveNodeCliReportFallbackMessage(report, online);

  async function handleCopyUpdateCommand(entry: CliVersionEntry) {
    const cmd = entry.updatePlan?.command;
    if (!cmd) return;
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedId(entry.id);
      toast.success(`已复制更新命令：${cmd}`);
      window.setTimeout(() => setCopiedId((prev) => (prev === entry.id ? null : prev)), 1600);
    } else {
      toast.error("复制失败，请手动复制");
    }
  }

  async function handleRunSafeUpdate(entry: CliVersionEntry, forceIfBusy = false) {
    if (!entry.updatePlan?.runnable) return;
    if (!forceIfBusy && updatingClis.has(entry.id)) return;
    const targetHubUrl = hubUrl;
    const targetNodeId = nodeId;
    if (!forceIfBusy) {
      const ok = await confirm({
        title: `在节点「${nodeDisplayName}」更新 ${entry.displayName}？`,
        description: `将在该节点安全执行更新命令（无 shell 注入）：${entry.updatePlan.command}。若该 Provider 当前有活跃会话正在运行，系统会自动保护并提示。`,
        detail: `${entry.installedVersion ?? "unknown"} → ${entry.latestVersion ?? "latest"}`,
        confirmLabel: "确认更新",
      });
      if (!ok || hubUrlRef.current !== targetHubUrl || nodeIdRef.current !== targetNodeId) return;
    }

    setUpdatingClis((prev) => {
      const next = new Set(prev);
      next.add(entry.id);
      return next;
    });
    let retryingForced = false;
    try {
      const res = await updateNodeCli(targetHubUrl, targetNodeId, { cli: entry.id, forceIfBusy });
      if (hubUrlRef.current !== targetHubUrl || nodeIdRef.current !== targetNodeId) return;
      if (res.ok) {
        toast.success(
          `${entry.displayName} 更新完成：${res.previousVersion ?? "?"} → ${res.newVersion ?? "?"}`,
        );
        await onRefreshNode?.(targetNodeId);
      } else {
        toast.error(res.error || `${entry.displayName} 更新失败`);
      }
    } catch (err) {
      if (hubUrlRef.current !== targetHubUrl || nodeIdRef.current !== targetNodeId) return;
      if (!forceIfBusy && err instanceof HubApiError && err.status === 409 && err.code === "PROVIDER_BUSY") {
        const forceOk = await confirm({
          title: `${entry.displayName} 当前有活跃会话`,
          description: `节点「${nodeDisplayName}」上仍有使用该 Provider 的活跃会话正在运行。是否仍要强制执行更新？`,
          detail: entry.updatePlan.command,
          confirmLabel: "强制更新",
        });
        if (forceOk && hubUrlRef.current === targetHubUrl && nodeIdRef.current === targetNodeId) {
          retryingForced = true;
          await handleRunSafeUpdate(entry, true);
          return;
        }
      } else {
        toast.error(err instanceof Error ? err.message : "CLI 更新失败");
      }
    } finally {
      if (!retryingForced && hubUrlRef.current === targetHubUrl && nodeIdRef.current === targetNodeId) {
        setUpdatingClis((prev) => {
          if (!prev.has(entry.id)) return prev;
          const next = new Set(prev);
          next.delete(entry.id);
          return next;
        });
      }
    }
  }

  return (
    <div
      className="v2-node-cua-accordion"
      data-testid={`node-cli-versions-section-${nodeId}`}
    >
      <button
        type="button"
        className="v2-node-cua-trigger"
        data-testid={`node-cli-versions-toggle-${nodeId}`}
        aria-expanded={expanded}
        onClick={() => setExpanded((prev) => !prev)}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
          <Package size={12} color="var(--accent-primary)" />
          <span>Agent CLI 版本</span>
          {loading ? (
            <span className="ui-badge" style={{ fontSize: 10 }}>
              <Loader2 size={10} className="nous-spin" /> 检查中
            </span>
          ) : report?.status === "unsupported_by_node" ? (
            <span
              className="ui-badge"
              data-testid={`node-cli-unsupported-badge-${nodeId}`}
              style={{ fontSize: 10 }}
            >
              节点需升级
            </span>
          ) : outdatedCount > 0 ? (
            <span
              className="ui-badge ui-badge-warn"
              data-testid={`node-cli-outdated-badge-${nodeId}`}
              style={{ fontSize: 10 }}
            >
              {outdatedCount} 项可更新
            </span>
          ) : installedEntries.length > 0 ? (
            <span className="ui-badge ui-badge-ok" style={{ fontSize: 10 }}>
              {installedEntries.length} 项已检测
            </span>
          ) : !online ? (
            <span className="ui-badge" style={{ fontSize: 10 }}>
              离线
            </span>
          ) : (
            <span className="ui-badge" style={{ fontSize: 10 }}>
              待检查
            </span>
          )}
        </span>
        {expanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
      </button>

      {expanded && (
        <div
          data-testid={`node-cli-versions-body-${nodeId}`}
          style={{
            padding: 10,
            borderTop: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            display: "flex",
            flexDirection: "column",
            gap: 8,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
            <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>
              自动识别本地安装来源（Native / Homebrew / npm / Winget）并匹配官方最新发布版本
            </span>
            {online && onRefreshNode && (
              <button
                type="button"
                className="ui-btn ui-btn-xs"
                disabled={loading}
                data-testid={`node-cli-refresh-btn-${nodeId}`}
                onClick={() => void onRefreshNode(nodeId)}
              >
                <RefreshCw size={11} className={loading ? "nous-spin" : undefined} />
                <span>重新检测</span>
              </button>
            )}
          </div>

          {fallbackMessage ? (
            <div
              data-testid={`node-cli-fallback-${nodeId}`}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                color: "var(--text-muted)",
                padding: "6px 8px",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-subtle)",
              }}
            >
              <AlertTriangle size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
              <span>{fallbackMessage}</span>
            </div>
          ) : !report || report.entries.length === 0 ? (
            <div style={{ fontSize: 12, color: "var(--text-muted)" }}>
              尚未检测到已安装的 Agent CLI，可点击上方「检查 CLI 更新」触发巡检。
            </div>
          ) : (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              {report.entries.map((entry) => {
                const statusMeta = resolveCliEntryStatusMeta(entry);
                const canRunUpdate =
                  online &&
                  entry.installed &&
                  entry.updatePlan?.runnable === true &&
                  entry.writable &&
                  entry.status === "outdated";
                const isUpdating = updatingClis.has(entry.id);

                return (
                  <div
                    key={entry.id}
                    data-testid={`node-cli-row-${nodeId}-${entry.id}`}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                      flexWrap: "wrap",
                      padding: "6px 8px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--bg-subtle)",
                      border: "1px solid var(--border-hairline)",
                    }}
                  >
                    <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        <strong style={{ fontSize: 12.5 }}>{entry.displayName}</strong>
                        <span className="ui-badge mono" style={{ fontSize: 10 }}>
                          {formatInstallSourceBadge(entry.installSource)}
                        </span>
                        <span className={`ui-badge ${statusMeta.badgeClass}`} style={{ fontSize: 10 }}>
                          {statusMeta.label}
                        </span>
                      </div>
                      <div className="mono" style={{ fontSize: 11, color: "var(--text-muted)" }}>
                        {entry.installed ? (
                          <>
                            当前 {entry.installedVersion ?? "unknown"}
                            {entry.latestVersion ? ` · 最新 ${entry.latestVersion}` : ""}
                            {entry.lookupError ? ` · 源查询降级 (${entry.lookupError})` : ""}
                          </>
                        ) : (
                          "未在 PATH 中检测到"
                        )}
                      </div>
                      {!canRunUpdate && entry.installed && entry.updatePlan?.note && (
                        <div
                          data-testid={`node-cli-note-${nodeId}-${entry.id}`}
                          style={{ fontSize: 10.5, color: "var(--text-muted)" }}
                        >
                          {entry.updatePlan.note}
                        </div>
                      )}
                    </div>

                    {entry.installed && entry.updatePlan && (canRunUpdate || isCopyableCliUpdateCommand(entry.updatePlan)) && (
                      <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0 }}>
                        {isCopyableCliUpdateCommand(entry.updatePlan) && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-xs"
                            data-testid={`node-cli-copy-${nodeId}-${entry.id}`}
                            title={`复制命令：${entry.updatePlan.command}`}
                            onClick={() => void handleCopyUpdateCommand(entry)}
                          >
                            {copiedId === entry.id ? <Check size={11} /> : <Copy size={11} />}
                            <span>{copiedId === entry.id ? "已复制" : "复制命令"}</span>
                          </button>
                        )}
                        {canRunUpdate && (
                          <button
                            type="button"
                            className="ui-btn ui-btn-primary ui-btn-xs"
                            data-testid={`node-cli-update-${nodeId}-${entry.id}`}
                            disabled={isUpdating}
                            onClick={() => void handleRunSafeUpdate(entry)}
                          >
                            {isUpdating ? (
                              <Loader2 size={11} className="nous-spin" />
                            ) : (
                              <ArrowUpCircle size={11} />
                            )}
                            <span>{isUpdating ? "更新中..." : "立即更新"}</span>
                          </button>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
