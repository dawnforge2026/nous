import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowUpRight,
  Bot,
  Check,
  CheckCircle2,
  Copy,
  Eye,
  Hand,
  Loader2,
  Lock,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Wrench,
  XCircle,
} from "lucide-react";
import {
  formatNodeDisplay,
  syncNodeDoctor,
  type BrowserSsoHealth,
  type BrowserStreamMode,
  type BrowserTakeoverRecord,
  type NodeDoctorSyncResult,
  type NodeSummary,
} from "../../lib/api.js";
import {
  getBrowserInstallCliCommand,
  getBrowserLaunchModeMeta,
} from "../../lib/browser-takeover-ux.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { useConfirm } from "../../components/ConfirmDialog.js";
import type { ActiveBotLeaseInfo } from "./helpers.js";

export interface BrowserUnreadyDiagnosticProps {
  hubUrl: string;
  selectedNode: NodeSummary;
  nodeOnline: boolean;
  browserCapable: boolean;
  chromiumAvailable: boolean;
  onRefreshNodes?: () => void;
}

export function BrowserUnreadyDiagnostic({
  hubUrl,
  selectedNode,
  nodeOnline,
  browserCapable,
  chromiumAvailable,
  onRefreshNodes,
}: BrowserUnreadyDiagnosticProps) {
  const confirm = useConfirm();
  const [syncingDoctor, setSyncingDoctor] = useState(false);
  const [doctorReport, setDoctorReport] = useState<NodeDoctorSyncResult | null>(null);
  const [copiedCli, setCopiedCli] = useState(false);

  useEffect(() => {
    setDoctorReport(null);
  }, [selectedNode.id]);

  const cliFallback = useMemo(
    () => getBrowserInstallCliCommand(selectedNode.platform),
    [selectedNode.platform],
  );

  async function handleSyncBrowserEngine() {
    if (!nodeOnline || syncingDoctor) return;
    const ok = await confirm({
      title: `一键同步节点「${formatNodeDisplay(selectedNode)}」浏览器引擎？`,
      description:
        "将在目标节点执行受控依赖同步（安装/更新清单校验的 agent-browser 与浏览器组件），完成后自动刷新节点能力状态。",
      detail: `POST /api/v1/nodes/${selectedNode.id}/doctor/sync { "scope": "browser", "dryRun": false }`,
      confirmLabel: "确认开始同步",
      cancelLabel: "取消",
    });
    if (!ok) return;

    setSyncingDoctor(true);
    setDoctorReport(null);
    try {
      const res = await syncNodeDoctor(hubUrl, selectedNode.id, {
        scope: "browser",
        dryRun: false,
      });
      setDoctorReport(res.report);
      onRefreshNodes?.();
      if (res.capabilities?.agentBrowser || res.report?.allSynced) {
        toast.success(`节点「${formatNodeDisplay(selectedNode)}」浏览器引擎已就绪`);
      } else {
        toast.warning("同步已执行，但部分浏览器组件仍需手动安装（请参考下方命令）");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "同步浏览器引擎失败");
    } finally {
      setSyncingDoctor(false);
    }
  }

  async function handleCopyCliCommand(cmd: string) {
    const ok = await copyTextToClipboard(cmd);
    if (ok) {
      setCopiedCli(true);
      toast.success("已复制安装命令");
      window.setTimeout(() => setCopiedCli(false), 1800);
    } else {
      toast.error("复制失败，请手动选中命令复制");
    }
  }

  return (
    <div
      style={{
        maxWidth: 780,
        width: "100%",
        margin: "12px auto",
        display: "flex",
        flexDirection: "column",
        gap: 14,
      }}
    >
      {!nodeOnline ? (
        <div
          style={{
            border: "1px solid var(--status-warn)",
            borderRadius: "var(--radius-md)",
            padding: 18,
            background: "var(--status-warn-bg)",
            display: "flex",
            flexDirection: "column",
            gap: 10,
          }}
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 650 }}>
            <AlertTriangle size={17} color="var(--status-warn)" />
            <span>节点「{formatNodeDisplay(selectedNode)}」当前离线</span>
          </div>
          <p style={{ margin: 0, fontSize: 13, color: "var(--text-secondary)" }}>
            请确认目标节点上的 <span className="mono">nous-node-agent</span> 正在运行，或从顶部切换到其他已就绪的在线节点。
          </p>
          <div>
            <button
              type="button"
              className="ui-btn ui-btn-subtle ui-btn-sm"
              onClick={() => onRefreshNodes?.()}
            >
              <RefreshCw size={13} />
              <span>刷新节点状态</span>
            </button>
          </div>
        </div>
      ) : (
        <>
          {/* Split Diagnostic Card */}
          <div
            data-testid="browser-unready-diagnostic"
            className="nous-studio-card"
            style={{ padding: 18, gap: 14 }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 9 }}>
              <Wrench size={18} color="var(--status-warn)" />
              <div>
                <div style={{ fontSize: 14.5, fontWeight: 650 }}>
                  节点「{formatNodeDisplay(selectedNode)}」尚未就绪远程浏览器引擎
                </div>
                <div style={{ fontSize: 12.5, color: "var(--text-muted)", marginTop: 2 }}>
                  完成浏览器引擎同步后，即可在此保存持久登录态并接管 Bot 页面。
                </div>
              </div>
            </div>

            <div className="browser-diagnostic-grid">
              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-sm)",
                  padding: "11px 12px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>Chrome / Edge 浏览器</div>
                  <div style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                    本地无头 / 可视化内核
                  </div>
                </div>
                <span
                  className={`ui-badge ${chromiumAvailable ? "ui-badge-ok" : "ui-badge-danger"}`}
                >
                  {chromiumAvailable ? (
                    <>
                      <CheckCircle2 size={11} /> 已就绪
                    </>
                  ) : (
                    <>
                      <XCircle size={11} /> 未检测到
                    </>
                  )}
                </span>
              </div>

              <div
                style={{
                  border: "1px solid var(--border-hairline)",
                  borderRadius: "var(--radius-sm)",
                  padding: "11px 12px",
                  background: "var(--bg-subtle)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                }}
              >
                <div>
                  <div style={{ fontSize: 12.5, fontWeight: 600 }}>agent-browser 驱动</div>
                  <div className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", marginTop: 2 }}>
                    {selectedNode.capabilities?.agentBrowserVersion
                      ? `v${selectedNode.capabilities.agentBrowserVersion}`
                      : "未安装或未入 PATH"}
                  </div>
                </div>
                <span
                  className={`ui-badge ${browserCapable ? "ui-badge-ok" : "ui-badge-danger"}`}
                >
                  {browserCapable ? (
                    <>
                      <CheckCircle2 size={11} /> 已就绪
                    </>
                  ) : (
                    <>
                      <XCircle size={11} /> 未就绪
                    </>
                  )}
                </span>
              </div>
            </div>

            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              <button
                id="browser-doctor-sync-btn"
                type="button"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={syncingDoctor}
                onClick={() => void handleSyncBrowserEngine()}
              >
                {syncingDoctor ? (
                  <Loader2 size={13} className="nous-spin" />
                ) : (
                  <Wrench size={13} />
                )}
                <span>{syncingDoctor ? "正在同步浏览器引擎..." : "一键同步浏览器引擎"}</span>
              </button>
              <button
                type="button"
                className="ui-btn ui-btn-subtle ui-btn-sm"
                onClick={() => onRefreshNodes?.()}
              >
                <RefreshCw size={13} />
                <span>重新检测</span>
              </button>
            </div>

            {doctorReport && (
              <div
                style={{
                  borderRadius: "var(--radius-sm)",
                  padding: "10px 12px",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                  fontSize: 12,
                  display: "flex",
                  flexDirection: "column",
                  gap: 6,
                }}
              >
                <div style={{ fontWeight: 600 }}>
                  同步结果：{doctorReport.allSynced ? "全部完成" : "部分步骤需手动处理"}
                </div>
                {doctorReport.actions.map((act) => (
                  <div
                    key={`${act.kind}:${act.name}`}
                    className="mono"
                    style={{
                      display: "flex",
                      justifyContent: "space-between",
                      gap: 8,
                      fontSize: 11.5,
                      color: "var(--text-secondary)",
                    }}
                  >
                    <span>
                      {act.name}@{act.version}
                    </span>
                    <span>
                      {act.status}
                      {act.note ? ` · ${act.note}` : ""}
                    </span>
                  </div>
                ))}
              </div>
            )}

            {/* Copyable OS-specific CLI fallback */}
            <div
              style={{
                borderTop: "1px solid var(--border-hairline)",
                paddingTop: 12,
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div
                style={{
                  fontSize: 12,
                  color: "var(--text-muted)",
                  display: "flex",
                  alignItems: "center",
                  gap: 6,
                }}
              >
                <Terminal size={13} />
                <span>离线或受限网络环境可在目标节点手动执行（{cliFallback.label}）：</span>
              </div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  padding: "8px 10px",
                  borderRadius: "var(--radius-sm)",
                  background: "var(--bg-code)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <code
                  className="mono"
                  style={{
                    flex: 1,
                    fontSize: 12,
                    overflowX: "auto",
                    whiteSpace: "nowrap",
                  }}
                >
                  {cliFallback.command}
                </code>
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  onClick={() => void handleCopyCliCommand(cliFallback.command)}
                >
                  {copiedCli ? <Check size={12} /> : <Copy size={12} />}
                  <span>{copiedCli ? "已复制" : "复制"}</span>
                </button>
              </div>
            </div>
          </div>

          {/* First-run work-sso Preset Guide Card */}
          <div className="nous-studio-card" style={{ padding: 16, gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, fontSize: 13.5, fontWeight: 650 }}>
              <ShieldCheck size={15} color="var(--accent-primary)" />
              <span>首次使用指引：建立「work-sso」持久登录态档案</span>
            </div>
            <p style={{ margin: 0, fontSize: 12.5, color: "var(--text-secondary)", lineHeight: 1.6 }}>
              1. 浏览器引擎就绪后，在左侧档案区打开预设档案 <code className="mono">work-sso</code>，完成一次企业 SSO / MFA 登录。<br />
              2. Cookie 与本地存储将安全保留在该节点的隔离目录中，不会进入对话日志或环境变量。<br />
              3. 后续 Bot 执行巡检或网页操作遇到重新验证时，会通过「待你接管」通知你一键接管并无缝续跑。
            </p>
          </div>
        </>
      )}
    </div>
  );
}

export interface BrowserContextBannersProps {
  activeTakeover: BrowserTakeoverRecord | null;
  activeTakeoverBotName: string | null;
  onOpenSession?: (sessionId: string) => void;
  runSsoProbeOnComplete: boolean;
  onChangeRunSsoProbe: (checked: boolean) => void;
  resolvingTakeover: "complete" | "cancel" | null;
  onCompleteTakeover: () => Promise<void>;
  onCancelTakeover: () => Promise<void>;
  streamMode: BrowserStreamMode;
  activeBotLease: ActiveBotLeaseInfo | null;
  spectatedBotName: string | null;
  interactiveLockedByOther: boolean;
  interruptingBot: boolean;
  onInterruptBotAndTakeover: () => Promise<void>;
  pausedBotCount: number;
  statusMsg: string | null;
  ssoHealth: BrowserSsoHealth | null;
}

export function BrowserContextBanners({
  activeTakeover,
  activeTakeoverBotName,
  onOpenSession,
  runSsoProbeOnComplete,
  onChangeRunSsoProbe,
  resolvingTakeover,
  onCompleteTakeover,
  onCancelTakeover,
  streamMode,
  activeBotLease,
  spectatedBotName,
  interactiveLockedByOther,
  interruptingBot,
  onInterruptBotAndTakeover,
  pausedBotCount,
  statusMsg,
  ssoHealth,
}: BrowserContextBannersProps) {
  const activeTakeoverLaunchModeMeta = getBrowserLaunchModeMeta(activeTakeover?.launchMode);
  return (
    <>
      {activeTakeover ? (
        <div
          className="browser-context-banner"
          data-variant="takeover"
          data-testid="browser-takeover-banner"
        >
          <div style={{ display: "flex", flexDirection: "column", gap: 4, minWidth: 0, flex: 1 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
              <span className="ui-badge ui-badge-warn">待你接管</span>
              <span className="ui-badge">
                <Bot size={11} />
                <span>{activeTakeoverBotName}</span>
              </span>
              <span className="ui-badge mono">{activeTakeover.profileId}</span>
              {activeTakeoverLaunchModeMeta && (
                <span className={`ui-badge ${activeTakeoverLaunchModeMeta.badgeClass}`.trim()}>
                  {activeTakeoverLaunchModeMeta.label}
                </span>
              )}
              {onOpenSession && (
                <button
                  type="button"
                  className="ui-btn ui-btn-subtle ui-btn-xs"
                  onClick={() => onOpenSession(activeTakeover.sessionId)}
                >
                  <span>进入会话</span>
                  <ArrowUpRight size={11} />
                </button>
              )}
            </div>
            <div style={{ fontSize: 12.5, color: "var(--text-primary)", lineHeight: 1.45 }}>
              请求人工登录：{activeTakeover.reason}
            </div>
            {activeTakeover.handoffKind === "native_window" && activeTakeover.autoResumeOnClear && (
              <div style={{ fontSize: 11.5, color: "var(--text-secondary)" }}>
                在本机浏览器窗口完成验证后，系统将自动检测并恢复 Bot 执行。
              </div>
            )}
          </div>

          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <label
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                fontSize: 12,
                color: "var(--text-secondary)",
                cursor: "pointer",
                userSelect: "none",
              }}
              title="交还前自动探测一次当前登录态是否有效"
            >
              <input
                type="checkbox"
                checked={runSsoProbeOnComplete}
                onChange={(e) => onChangeRunSsoProbe(e.target.checked)}
              />
              <span>交还前校验登录态</span>
            </label>
            <button
              id="browser-takeover-complete-btn"
              type="button"
              className="ui-btn ui-btn-primary ui-btn-sm"
              disabled={resolvingTakeover !== null}
              onClick={() => void onCompleteTakeover()}
            >
              {resolvingTakeover === "complete" ? (
                <Loader2 size={13} className="nous-spin" />
              ) : (
                <CheckCircle2 size={13} />
              )}
              <span>我已完成，交还 Bot 继续</span>
            </button>
            <button
              id="browser-takeover-cancel-btn"
              type="button"
              className="ui-btn ui-btn-danger-ghost ui-btn-sm"
              disabled={resolvingTakeover !== null}
              onClick={() => void onCancelTakeover()}
            >
              <span>{resolvingTakeover === "cancel" ? "取消中..." : "取消接管"}</span>
            </button>
          </div>
        </div>
      ) : streamMode === "spectate" || (activeBotLease && !activeBotLease.paused) ? (
        <div
          className="browser-context-banner"
          data-variant="spectate"
          data-testid="browser-spectate-banner"
        >
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span className="ui-badge ui-badge-accent">
              <Eye size={11} />
              <span>旁观 Bot 操作中</span>
            </span>
            {spectatedBotName && (
              <span className="ui-badge">
                <Bot size={11} />
                <span>{spectatedBotName}</span>
              </span>
            )}
            <span style={{ fontSize: 12.5, color: "var(--text-secondary)" }}>
              当前画面为只读模式，防止误触打断 Bot 操作。
            </span>
            {interactiveLockedByOther && (
              <span className="ui-badge ui-badge-warn">
                <Lock size={11} /> 另一位查看者正在交互接管
              </span>
            )}
          </div>
          <button
            id="browser-interrupt-takeover-btn"
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={interruptingBot}
            onClick={() => void onInterruptBotAndTakeover()}
          >
            {interruptingBot ? (
              <Loader2 size={13} className="nous-spin" />
            ) : (
              <Hand size={13} />
            )}
            <span>暂停 Bot 并接管</span>
          </button>
        </div>
      ) : null}

      {/* Status / Feedback Strip */}
      {(statusMsg || ssoHealth || pausedBotCount > 0) && (
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
          {pausedBotCount > 0 && (
            <span className="ui-badge ui-badge-warn">
              <Lock size={11} /> 已保护性暂停 {pausedBotCount} 个同档案 Bot 写入
            </span>
          )}
          {statusMsg && (
            <span className="ui-badge" data-testid="browser-status-msg">
              {statusMsg}
            </span>
          )}
          {ssoHealth && (
            <span
              className={`ui-badge ${
                ssoHealth.status === "healthy" ? "ui-badge-ok" : "ui-badge-warn"
              }`}
            >
              登录态：{ssoHealth.status === "healthy" ? "正常有效" : ssoHealth.status}
              {ssoHealth.detail ? ` — ${ssoHealth.detail}` : ""}
            </span>
          )}
        </div>
      )}
    </>
  );
}
