import { useCallback, useEffect, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  Loader2,
  RefreshCw,
  Stethoscope,
  X,
  XCircle,
} from "lucide-react";
import {
  formatNodeDisplay,
  runNodeDoctor,
  syncNodeDoctor,
  type NodeDoctorCheckItem,
  type NodeDoctorReport,
  type NodeDoctorSyncAction,
  type NodeDoctorSyncResult,
  type NodeSummary,
} from "../lib/api.js";
import { useConfirm } from "./ConfirmDialog.js";

export interface NodeDoctorModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  node: NodeSummary | null;
  onRefreshNodes?: () => void;
}

export interface DoctorCheckDisplayMeta {
  category: string;
  fallbackHint?: string;
}

/**
 * Pure helper mapping doctor check identifiers to human-readable runtime categories
 * and actionable fallback hints when a check is `warn` / `missing` / `error`.
 */
export function resolveDoctorCheckMeta(check: Pick<NodeDoctorCheckItem, "name" | "status" | "note">): DoctorCheckDisplayMeta {
  const name = check.name.toLowerCase();
  let category = "Runtime";
  let defaultHint: string | undefined;

  if (name === "node") {
    category = "Runtime";
    defaultHint = "请升级至 Node.js >= 22.12.0";
  } else if (name === "git") {
    category = "VCS";
    defaultHint = "请安装 Git 并确保在 PATH 中可用";
  } else if (name === "herdr-core" || name === "hc") {
    category = "PTY";
    defaultHint = "点击下方「同步缺失依赖」安装 SHA-256 校验的 herdr-core";
  } else if (name === "agent-browser" || name === "chrome" || name === "chromium") {
    category = "Browser";
    defaultHint =
      name === "agent-browser"
        ? "点击下方「同步缺失依赖」安装 manifest 锁定版本的 agent-browser"
        : "请在本机安装 Chrome / Chromium / Edge 浏览器";
  } else if (name.endsWith("-acp") || name.includes("acp")) {
    category = "ACP";
    defaultHint = "如需使用该 Provider，请点击同步或安装对应 ACP 适配器";
  } else if (name === "os-sandbox" || name.includes("sandbox")) {
    category = "Sandbox";
    defaultHint = "当前未启用 OS 沙箱，Hub 凭据隔离与 ACP 审批仍保持生效";
  } else if (name === "desktop-cua" || name.includes("cua")) {
    category = "Desktop CUA";
    defaultHint = "桌面自动化为可选能力，按需安装对应 OS CUA Helper";
  }

  return {
    category,
    fallbackHint: check.note || (check.status !== "ok" ? defaultHint : undefined),
  };
}

export interface DoctorStatusBadgeSpec {
  label: string;
  badgeClass: "ui-badge-ok" | "ui-badge-warn" | "ui-badge-danger";
}

export function resolveDoctorStatusBadge(status: NodeDoctorCheckItem["status"]): DoctorStatusBadgeSpec {
  if (status === "ok") {
    return { label: "ok", badgeClass: "ui-badge-ok" };
  }
  if (status === "warn") {
    return { label: "warn", badgeClass: "ui-badge-warn" };
  }
  if (status === "error") {
    return { label: "error", badgeClass: "ui-badge-danger" };
  }
  return { label: "missing", badgeClass: "ui-badge-danger" };
}

export function resolveSyncActionBadge(status: NodeDoctorSyncAction["status"]): {
  label: string;
  badgeClass: "ui-badge-ok" | "ui-badge-warn" | "ui-badge-danger" | "";
} {
  switch (status) {
    case "installed":
      return { label: "已安装", badgeClass: "ui-badge-ok" };
    case "up_to_date":
      return { label: "已是最新", badgeClass: "ui-badge-ok" };
    case "planned":
      return { label: "计划安装", badgeClass: "ui-badge-warn" };
    case "failed":
      return { label: "失败", badgeClass: "ui-badge-danger" };
    default:
      return { label: "已跳过", badgeClass: "" };
  }
}

export function summarizeDoctorChecks(checks: readonly NodeDoctorCheckItem[]): {
  ok: number;
  warn: number;
  missing: number;
} {
  let ok = 0;
  let warn = 0;
  let missing = 0;
  for (const item of checks) {
    if (item.status === "ok") ok += 1;
    else if (item.status === "warn") warn += 1;
    else missing += 1;
  }
  return { ok, warn, missing };
}

export interface NodeDoctorReportBodyProps {
  loading: boolean;
  error: string | null;
  report: NodeDoctorReport | null;
  syncResult: NodeDoctorSyncResult | null;
}

export function NodeDoctorReportBody({
  loading,
  error,
  report,
  syncResult,
}: NodeDoctorReportBodyProps) {
  const checks = report?.checks ?? [];
  const counts = summarizeDoctorChecks(checks);

  return (
    <>
      {error && (
        <div
          role="alert"
          data-testid="node-doctor-error"
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 10,
            padding: "9px 12px",
            borderRadius: "var(--radius-sm)",
            background: "var(--status-danger-bg)",
            border: "1px solid color-mix(in srgb, var(--status-danger) 35%, transparent)",
            color: "var(--status-danger)",
            fontSize: 12.5,
          }}
        >
          <span
            style={{
              display: "inline-flex",
              alignItems: "center",
              gap: 6,
              minWidth: 0,
              wordBreak: "break-word",
            }}
          >
            <XCircle size={14} style={{ flexShrink: 0 }} />
            <span>{error}</span>
          </span>
        </div>
      )}

      <div
        style={{
          flex: 1,
          minHeight: 0,
          overflowY: "auto",
          display: "flex",
          flexDirection: "column",
          gap: 12,
        }}
      >
        {loading && !report && (
          <div
            data-testid="node-doctor-loading"
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "center",
              gap: 8,
              padding: "36px 16px",
              color: "var(--text-muted)",
              fontSize: 13,
            }}
          >
            <Loader2 size={16} className="spin" />
            <span>正在远程执行节点诊断 (Doctor)...</span>
          </div>
        )}

        {report && (
          <>
            <div className="v2-doctor-summary" data-testid="node-doctor-summary">
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span
                  className={`ui-badge ${
                    !report.healthy || counts.missing > 0
                      ? "ui-badge-danger"
                      : counts.warn > 0
                        ? "ui-badge-warn"
                        : "ui-badge-ok"
                  }`}
                >
                  {!report.healthy || counts.missing > 0
                    ? "存在缺失项"
                    : counts.warn > 0
                      ? "部分告警"
                      : "节点健康"}
                </span>
                <span className="mono" style={{ color: "var(--text-secondary)" }}>
                  {report.platform}/{report.arch}
                </span>
                <span className="mono" style={{ color: "var(--text-secondary)" }}>
                  Node {report.nodeVersion}
                </span>
                <span className="mono" style={{ color: "var(--text-secondary)" }}>
                  Sandbox: {report.osSandbox}
                </span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <span className="ui-badge ui-badge-ok mono">{counts.ok} ok</span>
                {counts.warn > 0 && <span className="ui-badge ui-badge-warn mono">{counts.warn} warn</span>}
                {counts.missing > 0 && (
                  <span className="ui-badge ui-badge-danger mono">{counts.missing} missing</span>
                )}
              </div>
            </div>

            <div className="v2-doctor-check-list" data-testid="node-doctor-checks">
              {checks.map((check) => {
                const meta = resolveDoctorCheckMeta(check);
                const badge = resolveDoctorStatusBadge(check.status);
                return (
                  <div
                    key={check.name}
                    className="v2-doctor-check-row"
                    data-testid={`node-doctor-check-${check.name}`}
                    data-check-status={check.status}
                  >
                    <div className="v2-doctor-check-head">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flexWrap: "wrap" }}>
                        {check.status === "ok" ? (
                          <CheckCircle2 size={13} color="var(--status-ok)" style={{ flexShrink: 0 }} />
                        ) : check.status === "warn" ? (
                          <AlertTriangle size={13} color="var(--status-warn)" style={{ flexShrink: 0 }} />
                        ) : (
                          <XCircle size={13} color="var(--status-danger)" style={{ flexShrink: 0 }} />
                        )}
                        <strong className="mono" style={{ fontSize: 12.5 }}>
                          {check.name}
                        </strong>
                        <span className="ui-badge" style={{ fontSize: 10 }}>
                          {meta.category}
                        </span>
                      </div>
                      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                        {(check.detectedVersion || check.expectedVersion) && (
                          <span className="mono" style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                            {check.detectedVersion ?? "未检测到"}
                            {check.expectedVersion ? ` (期望 ${check.expectedVersion})` : ""}
                          </span>
                        )}
                        <span className={`ui-badge ${badge.badgeClass} mono`} style={{ fontSize: 10.5 }}>
                          {badge.label}
                        </span>
                      </div>
                    </div>

                    {check.path && (
                      <div
                        className="mono"
                        title={check.path}
                        style={{
                          fontSize: 11,
                          color: "var(--text-muted)",
                          overflow: "hidden",
                          textOverflow: "ellipsis",
                          whiteSpace: "nowrap",
                        }}
                      >
                        {check.path}
                      </div>
                    )}

                    {meta.fallbackHint && (
                      <div style={{ fontSize: 11.5, color: "var(--text-secondary)", lineHeight: 1.45 }}>
                        {meta.fallbackHint}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </>
        )}

        {syncResult && (
          <div className="v2-doctor-sync-list" data-testid="node-doctor-sync-results">
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
              <strong style={{ fontSize: 12.5 }}>依赖同步结果 ({syncResult.targetKey})</strong>
              <span className={`ui-badge ${syncResult.allSynced ? "ui-badge-ok" : "ui-badge-warn"}`}>
                {syncResult.allSynced ? "全部完成" : "存在失败项"}
              </span>
            </div>
            {syncResult.actions.length === 0 ? (
              <div style={{ fontSize: 12, color: "var(--text-muted)" }}>无需额外同步操作。</div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {syncResult.actions.map((action) => {
                  const actionBadge = resolveSyncActionBadge(action.status);
                  return (
                    <div
                      key={`${action.kind}:${action.name}`}
                      data-testid={`node-doctor-sync-action-${action.name}`}
                      style={{
                        display: "flex",
                        flexDirection: "column",
                        gap: 2,
                        padding: "6px 8px",
                        borderRadius: "var(--radius-sm)",
                        background: "var(--bg-surface)",
                        border: "1px solid var(--border-hairline)",
                        fontSize: 11.5,
                      }}
                    >
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                        <span className="mono" style={{ fontWeight: 600 }}>
                          {action.name}@{action.version}
                        </span>
                        <span className={`ui-badge ${actionBadge.badgeClass}`} style={{ fontSize: 10 }}>
                          {actionBadge.label}
                        </span>
                      </div>
                      {action.installedPath && (
                        <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                          {action.installedPath}
                        </div>
                      )}
                      {action.note && (
                        <div style={{ fontSize: 11, color: "var(--text-secondary)" }}>
                          {action.note}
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
    </>
  );
}

/**
 * Pure sequence + node-identity fence verifying whether an asynchronous Doctor / Doctor-Sync
 * response still belongs to the currently open modal target.
 */
export function shouldApplyNodeDoctorResponse(params: {
  requestSeq: number;
  currentSeq: number;
  modalOpen: boolean;
  targetNodeId: string;
  currentNodeId: string | null;
  targetHubUrl: string;
  currentHubUrl: string;
}): boolean {
  return (
    params.modalOpen &&
    params.requestSeq === params.currentSeq &&
    params.currentNodeId === params.targetNodeId &&
    params.currentHubUrl === params.targetHubUrl
  );
}

export function NodeDoctorModal({
  open,
  onOpenChange,
  hubUrl,
  node,
  onRefreshNodes,
}: NodeDoctorModalProps) {
  const confirm = useConfirm();
  const [loading, setLoading] = useState(false);
  const [syncingNodeId, setSyncingNodeId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<NodeDoctorReport | null>(null);
  const [syncResult, setSyncResult] = useState<NodeDoctorSyncResult | null>(null);
  const [syncScope, setSyncScope] = useState<"all" | "browser">("all");
  const requestSeqRef = useRef(0);
  const openRef = useRef(open);
  openRef.current = open;
  const currentNodeIdRef = useRef<string | null>(node?.id ?? null);
  currentNodeIdRef.current = node?.id ?? null;
  const hubUrlRef = useRef(hubUrl);
  hubUrlRef.current = hubUrl;
  const reportRef = useRef<NodeDoctorReport | null>(report);
  reportRef.current = report;

  const isSyncingCurrentNode = Boolean(node && syncingNodeId === node.id);

  const runCheck = useCallback(
    async (targetNode: NodeSummary) => {
      const targetHubUrl = hubUrl;
      const targetNodeId = targetNode.id;
      const seq = ++requestSeqRef.current;
      setLoading(true);
      setError(null);
      try {
        const res = await runNodeDoctor(targetHubUrl, targetNodeId);
        if (
          !shouldApplyNodeDoctorResponse({
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
            modalOpen: openRef.current,
            targetNodeId,
            currentNodeId: currentNodeIdRef.current,
            targetHubUrl,
            currentHubUrl: hubUrlRef.current,
          })
        ) {
          return;
        }
        setReport(res.report);
        onRefreshNodes?.();
      } catch (err) {
        if (
          !shouldApplyNodeDoctorResponse({
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
            modalOpen: openRef.current,
            targetNodeId,
            currentNodeId: currentNodeIdRef.current,
            targetHubUrl,
            currentHubUrl: hubUrlRef.current,
          })
        ) {
          return;
        }
        setError(err instanceof Error ? err.message : "远程节点体检失败");
      } finally {
        if (
          shouldApplyNodeDoctorResponse({
            requestSeq: seq,
            currentSeq: requestSeqRef.current,
            modalOpen: openRef.current,
            targetNodeId,
            currentNodeId: currentNodeIdRef.current,
            targetHubUrl,
            currentHubUrl: hubUrlRef.current,
          })
        ) {
          setLoading(false);
        }
      }
    },
    [hubUrl, onRefreshNodes],
  );

  useEffect(() => {
    if (!open || !node) {
      requestSeqRef.current += 1;
      setLoading(false);
      return;
    }
    setReport(null);
    setSyncResult(null);
    setError(null);
    void runCheck(node);
    return () => {
      requestSeqRef.current += 1;
    };
  }, [open, node?.id, runCheck]);

  async function handleSyncDependencies() {
    if (!node || syncingNodeId === node.id) return;
    const targetNode = node;
    const targetNodeId = node.id;
    const targetHubUrl = hubUrl;
    const scopeLabel = syncScope === "all" ? "全部清单依赖 (all)" : "仅浏览器依赖 (browser)";
    const ok = await confirm({
      title: `同步节点「${formatNodeDisplay(targetNode)}」缺失依赖？`,
      description:
        `将在远程节点上执行 SHA-256 校验安装与版本对齐（范围：${scopeLabel}），并实时刷新节点能力，无需重启 node-agent。`,
      detail: `POST /api/v1/nodes/${targetNodeId}/doctor/sync { "scope": "${syncScope}", "dryRun": false }`,
      confirmLabel: "确认同步依赖",
      variant: "default",
    });
    if (
      !ok ||
      !openRef.current ||
      currentNodeIdRef.current !== targetNodeId ||
      hubUrlRef.current !== targetHubUrl
    ) {
      return;
    }

    const seq = ++requestSeqRef.current;
    setSyncingNodeId(targetNodeId);
    setError(null);
    try {
      const res = await syncNodeDoctor(targetHubUrl, targetNodeId, {
        scope: syncScope,
        dryRun: false,
      });
      if (
        !shouldApplyNodeDoctorResponse({
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
          modalOpen: openRef.current,
          targetNodeId,
          currentNodeId: currentNodeIdRef.current,
          targetHubUrl,
          currentHubUrl: hubUrlRef.current,
        })
      ) {
        return;
      }
      setSyncResult(res.report);
      if (res.report.doctor && Array.isArray(res.report.doctor.checks)) {
        const latestReport = reportRef.current;
        setReport({
          platform: res.report.doctor.platform ?? res.report.platform,
          arch: res.report.doctor.arch ?? res.report.arch,
          nodeVersion: res.report.doctor.nodeVersion ?? latestReport?.nodeVersion ?? "-",
          osSandbox: res.report.doctor.osSandbox ?? latestReport?.osSandbox ?? "-",
          checks: res.report.doctor.checks,
          capabilities: res.capabilities ?? res.report.capabilities ?? res.report.doctor.capabilities,
          healthy: res.report.doctor.healthy,
        });
      }
      if (res.report.allSynced) {
        toast.success(`节点 ${formatNodeDisplay(targetNode)} 依赖同步完成`);
      } else {
        toast.warning("部分依赖同步未成功，请查看下方详情");
      }
      onRefreshNodes?.();
    } catch (err) {
      if (
        !shouldApplyNodeDoctorResponse({
          requestSeq: seq,
          currentSeq: requestSeqRef.current,
          modalOpen: openRef.current,
          targetNodeId,
          currentNodeId: currentNodeIdRef.current,
          targetHubUrl,
          currentHubUrl: hubUrlRef.current,
        })
      ) {
        return;
      }
      const msg = err instanceof Error ? err.message : "同步缺失依赖失败";
      setError(msg);
      toast.error(msg);
    } finally {
      setSyncingNodeId((prev) => (prev === targetNodeId ? null : prev));
    }
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" style={{ zIndex: 70 }} />
        <Dialog.Content
          className="radix-content"
          data-testid="node-doctor-modal"
          style={{
            zIndex: 71,
            width: "min(680px, calc(100vw - 24px))",
            maxHeight: "calc(100vh - 36px)",
            padding: 20,
            display: "flex",
            flexDirection: "column",
            gap: 14,
            overflow: "hidden",
          }}
          onCloseAutoFocus={(e) => {
            e.preventDefault();
          }}
        >
          {/* Header */}
          <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 10, minWidth: 0 }}>
              <div
                style={{
                  width: 34,
                  height: 34,
                  borderRadius: "var(--radius-md)",
                  flexShrink: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  background: "var(--accent-teal-soft)",
                  color: "var(--accent-teal)",
                }}
              >
                <Stethoscope size={17} />
              </div>
              <div style={{ minWidth: 0 }}>
                <Dialog.Title style={{ margin: 0, fontSize: 15.5, fontWeight: 650, lineHeight: 1.3 }}>
                  节点体检 (Doctor){node ? ` · ${formatNodeDisplay(node)}` : ""}
                </Dialog.Title>
                <Dialog.Description style={{ margin: "2px 0 0", fontSize: 12, color: "var(--text-muted)" }}>
                  {node ? `${node.id} · 远程检测依赖版本、ACP 适配器、OS 沙箱与 CUA 运行态` : "远程节点运行态诊断"}
                </Dialog.Description>
              </div>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                aria-label="关闭节点体检弹窗"
                data-testid="node-doctor-close-btn"
              >
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>

          <NodeDoctorReportBody
            loading={loading}
            error={error}
            report={report}
            syncResult={syncResult}
          />

          {/* Footer Controls */}
          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              flexWrap: "wrap",
              gap: 8,
              paddingTop: 10,
              borderTop: "1px solid var(--border-hairline)",
            }}
          >
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 6,
                fontSize: 12,
                color: "var(--text-secondary)",
              }}
            >
              <span>同步范围</span>
              <select
                aria-label="依赖同步范围"
                data-testid="node-doctor-sync-scope"
                value={syncScope}
                disabled={isSyncingCurrentNode}
                onChange={(e) => setSyncScope(e.target.value === "browser" ? "browser" : "all")}
                style={{
                  height: 28,
                  padding: "0 8px",
                  borderRadius: "var(--radius-sm)",
                  border: "1px solid var(--border-hairline)",
                  background: "var(--bg-surface)",
                  color: "var(--text-primary)",
                  fontSize: 12,
                }}
              >
                <option value="all">全部依赖 (all)</option>
                <option value="browser">仅浏览器 (browser)</option>
              </select>
            </label>

            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <button
                type="button"
                className="ui-btn ui-btn-sm"
                data-testid="node-doctor-rerun-btn"
                disabled={!node || loading || isSyncingCurrentNode}
                onClick={() => node && void runCheck(node)}
              >
                <RefreshCw size={13} className={loading ? "spin" : undefined} />
                <span>{loading ? "检测中..." : "重新检测"}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                data-testid="node-doctor-sync-btn"
                disabled={!node || loading || isSyncingCurrentNode}
                onClick={() => void handleSyncDependencies()}
              >
                {isSyncingCurrentNode ? <Loader2 size={13} className="spin" /> : <Download size={13} />}
                <span>{isSyncingCurrentNode ? "同步中..." : "同步缺失依赖 (Doctor Sync)"}</span>
              </button>
            </div>
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
