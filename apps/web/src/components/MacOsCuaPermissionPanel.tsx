import { useEffect, useState } from "react";
import { toast } from "sonner";
import {
  CheckCircle2,
  Eye,
  FolderOpen,
  HelpCircle,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  XCircle,
} from "lucide-react";
import {
  formatNodeDisplay,
  syncNodeDoctor,
  type DesktopCuaCapabilitiesSummary,
  type DesktopCuaPermissionState,
  type NodeSummary,
} from "../lib/api.js";
import { isMacOS } from "../lib/platform.js";
import {
  isTauriDesktop,
  openMacOsPrivacyPane,
  resetMacOsCuaPermissions,
  revealCuaHelperInFinder,
  triggerMacOsCuaPermissionPrompt,
  type MacOsCuaPermissionKind,
} from "../lib/tauri-bridge.js";

export interface MacOsCuaPermissionPanelProps {
  hubUrl: string;
  /** Optional macOS node whose Desktop CUA capabilities are shown and re-checked via doctor/sync. */
  node?: NodeSummary | null;
  /** Compact inline style inside NodesView cards vs standalone section style in SettingsView. */
  compact?: boolean;
  onRefreshNodes?: () => void;
}

function renderPermissionPill(label: string, state: DesktopCuaPermissionState) {
  const badgeClass =
    state === "granted"
      ? "ui-badge-ok"
      : state === "denied"
        ? "ui-badge-danger"
        : "ui-badge-warn";
  const statusText =
    state === "granted" ? "已授权" : state === "denied" ? "未授权" : "未知";
  const Icon =
    state === "granted" ? CheckCircle2 : state === "denied" ? XCircle : HelpCircle;

  return (
    <span className={`ui-badge ${badgeClass}`} style={{ gap: 5 }}>
      <Icon size={11} />
      <span>{label}：</span>
      <strong>{statusText}</strong>
    </span>
  );
}

export function MacOsCuaPermissionPanel({
  hubUrl,
  node = null,
  compact = false,
  onRefreshNodes,
}: MacOsCuaPermissionPanelProps) {
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [overrideCaps, setOverrideCaps] = useState<DesktopCuaCapabilitiesSummary | null>(null);

  useEffect(() => {
    setOverrideCaps(null);
  }, [hubUrl, node?.id]);

  const canRunMacNativeActions = isTauriDesktop() && isMacOS();
  const desktopCua = overrideCaps ?? node?.capabilities.desktopCua ?? null;
  const axState: DesktopCuaPermissionState = desktopCua?.permissions?.accessibility ?? "unknown";
  const srState: DesktopCuaPermissionState = desktopCua?.permissions?.screenRecording ?? "unknown";
  const helperPath = desktopCua?.helperPath ?? "~/.nous/tools/NousCuaHelper.app";
  const responsibleProcess = desktopCua?.responsibleProcess ?? "dev.nous.cua-helper";

  const bothGranted = axState === "granted" && srState === "granted";
  const disabledByPolicy = desktopCua?.unavailableReason === "DESKTOP_CUA_DISABLED";
  const helperMissing = desktopCua?.unavailableReason === "HELPER_UNAVAILABLE";

  async function handleRequestAndOpenPane(kind: MacOsCuaPermissionKind) {
    setBusyAction(kind);
    const label = kind === "accessibility" ? "辅助功能" : "屏幕录制";
    try {
      const promptRes = await triggerMacOsCuaPermissionPrompt(kind);
      const paneRes = await openMacOsPrivacyPane(kind);
      if (promptRes.ok && paneRes.ok) {
        toast.success(`已向 macOS 注册 NousCuaHelper 并打开「${label}」设置，请勾选后点击「重新检测权限」`);
      } else if (!promptRes.ok && paneRes.ok) {
        toast.warning(`${promptRes.message}；已为您打开「${label}」设置面板`);
      } else if (promptRes.ok) {
        toast.info(promptRes.message);
      } else {
        toast.error(promptRes.message || paneRes.message || `无法打开「${label}」设置`);
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRevealInFinder() {
    setBusyAction("finder");
    try {
      const res = await revealCuaHelperInFinder();
      if (res.ok) {
        toast.success(res.message);
      } else {
        toast.warning(res.message || "未能在 Finder 中找到 NousCuaHelper.app");
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleResetTccCache() {
    setBusyAction("reset-tcc");
    try {
      const res = await resetMacOsCuaPermissions();
      if (res.ok) {
        setOverrideCaps(null);
        toast.success(
          "已清除旧版授权缓存，请依次点击「一键申请」重新添加并勾选 NousCuaHelper，完成后点击「重新检测权限」",
        );
      } else {
        toast.error(res.message || "重置旧版授权缓存失败");
      }
    } finally {
      setBusyAction(null);
    }
  }

  async function handleRecheckPermissions() {
    if (!node) {
      onRefreshNodes?.();
      toast.info(
        "当前 Hub 暂无在线的 macOS 节点；已刷新节点列表，请确认本机 macOS node-agent 已连接至当前 Hub 后再检测权限",
      );
      return;
    }
    if (node.status !== "online") {
      onRefreshNodes?.();
      toast.warning(`节点「${formatNodeDisplay(node)}」当前离线，已刷新节点列表；请待节点上线后再重新检测权限`);
      return;
    }
    setBusyAction("recheck");
    try {
      const res = await syncNodeDoctor(hubUrl, node.id, { scope: "all", dryRun: true });
      const fresh = res.capabilities?.desktopCua ?? null;
      if (fresh) {
        setOverrideCaps(fresh);
      }
      onRefreshNodes?.();
      const nextAx = fresh?.permissions?.accessibility ?? "unknown";
      const nextSr = fresh?.permissions?.screenRecording ?? "unknown";
      if (nextAx === "granted" && nextSr === "granted") {
        toast.success("Desktop CUA 权限检测通过：辅助功能与屏幕录制均已授权");
      } else {
        const fmt = (v: DesktopCuaPermissionState) =>
          v === "granted" ? "已授权" : v === "denied" ? "未授权" : "未知";
        toast.info(`已刷新权限状态：辅助功能(${fmt(nextAx)}) · 屏幕录制(${fmt(nextSr)})`);
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重新检测 Desktop CUA 权限失败");
    } finally {
      setBusyAction(null);
    }
  }

  return (
    <div
      style={{
        border: "1px solid var(--border-hairline)",
        borderRadius: compact ? "var(--radius-sm)" : "var(--radius-md)",
        padding: compact ? "10px 12px" : 16,
        background: compact ? "var(--bg-subtle)" : "var(--bg-surface)",
        boxShadow: compact ? undefined : "var(--shadow-xs)",
        display: "flex",
        flexDirection: "column",
        gap: compact ? 8 : 10,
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
            gap: 6,
            fontWeight: 650,
            fontSize: compact ? 12.5 : 14,
          }}
        >
          {bothGranted ? (
            <ShieldCheck size={compact ? 14 : 16} color="var(--status-ok)" />
          ) : (
            <ShieldAlert size={compact ? 14 : 16} color="var(--status-warn)" />
          )}
          <span>Desktop CUA 权限状态</span>
          {node && !compact && (
            <span className="ui-badge mono" style={{ fontSize: 11 }}>
              {formatNodeDisplay(node)}
            </span>
          )}
        </div>
        <span
          className={`ui-badge ${
            bothGranted
              ? "ui-badge-ok"
              : disabledByPolicy
                ? ""
                : helperMissing
                  ? "ui-badge-danger"
                  : "ui-badge-warn"
          }`}
        >
          {bothGranted
            ? "权限已就绪"
            : disabledByPolicy
              ? "策略未启用"
              : helperMissing
                ? "未检测到 Helper"
                : "待授权"}
        </span>
      </div>

      {/* Live TCC status pills */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {renderPermissionPill("辅助功能 (Accessibility)", axState)}
        {renderPermissionPill("屏幕录制 (Screen Recording)", srState)}
      </div>

      {/* Helper path & responsible process */}
      <div
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 3,
          fontSize: 11.5,
          color: "var(--text-muted)",
        }}
      >
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
          }}
        >
          <span style={{ flexShrink: 0 }}>Helper 路径：</span>
          <code
            className="mono"
            title={helperPath}
            style={{
              overflow: "hidden",
              textOverflow: "ellipsis",
              whiteSpace: "nowrap",
              color: "var(--text-secondary)",
            }}
          >
            {helperPath}
          </code>
        </div>
        <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
          <span style={{ flexShrink: 0 }}>责任进程：</span>
          <code className="mono" style={{ color: "var(--text-secondary)" }}>
            {responsibleProcess}
          </code>
        </div>
      </div>

      {/* Action buttons */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6, paddingTop: 2 }}>
        {canRunMacNativeActions && (
          <>
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              disabled={busyAction !== null}
              onClick={() => void handleRequestAndOpenPane("accessibility")}
            >
              <ShieldCheck size={12} />
              <span>
                {busyAction === "accessibility" ? "正在打开..." : "一键申请 / 打开辅助功能设置"}
              </span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-xs"
              disabled={busyAction !== null}
              onClick={() => void handleRequestAndOpenPane("screen_recording")}
            >
              <Eye size={12} />
              <span>
                {busyAction === "screen_recording" ? "正在打开..." : "一键申请 / 打开屏幕录制设置"}
              </span>
            </button>
            <button
              type="button"
              className="ui-btn ui-btn-ghost ui-btn-xs"
              disabled={busyAction !== null}
              onClick={() => void handleRevealInFinder()}
            >
              <FolderOpen size={12} />
              <span>在 Finder 中显示 Helper</span>
            </button>
            {!bothGranted && (
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                disabled={busyAction !== null}
                onClick={() => void handleResetTccCache()}
              >
                <RotateCcw size={12} />
                <span>{busyAction === "reset-tcc" ? "重置中..." : "重置旧版授权缓存"}</span>
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="ui-btn ui-btn-primary ui-btn-xs"
          disabled={busyAction !== null}
          onClick={() => void handleRecheckPermissions()}
        >
          <RefreshCw size={12} />
          <span>{busyAction === "recheck" ? "检测中..." : "重新检测权限"}</span>
        </button>
      </div>

      {!bothGranted && canRunMacNativeActions && (
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
          升级版本后若系统设置开关已亮但仍显示未授权，可先点「重置旧版授权缓存」清除旧签名指纹后再重新勾选。
        </div>
      )}

      {!node ? (
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
          当前 Hub 暂无在线的 macOS 节点，请在本机启动 macOS node-agent 连接至当前 Hub 后再点击「重新检测权限」。
        </div>
      ) : node.status !== "online" ? (
        <div style={{ fontSize: 11.5, color: "var(--text-muted)", lineHeight: 1.45 }}>
          节点「{formatNodeDisplay(node)}」当前离线，待节点上线后即可重新检测 Desktop CUA 权限。
        </div>
      ) : null}
    </div>
  );
}
