import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import { CheckCircle2, ExternalLink, Globe, Loader2, Monitor } from "lucide-react";
import {
  completeBrowserTakeover,
  escalateBrowserProfileMode,
  focusBrowserWindow,
  refreshArtifactDownloadUrl,
  type BrowserLaunchMode,
  type BrowserTakeoverHandoffKind,
  type BrowserTakeoverRecord,
} from "../../lib/api.js";
import {
  formatBrowserEscalateError,
  getBrowserLaunchModeMeta,
  getTakeoverStatusMeta,
  resolveTakeoverThumbnailUrl,
  type BrowserTakeoverRouteParams,
} from "../../lib/browser-takeover-ux.js";
import type { TurnTakeoverItem } from "../../lib/chat-stream.js";

/**
 * Inline Browser Takeover Card rendered chronologically in ConversationStage alongside
 * StructuredApprovalCard for `browser_takeover_req` / `browser_takeover_res` durable events.
 */
export function BrowserTakeoverCard({
  hubUrl,
  takeover,
  liveOverrideStatus,
  liveTakeover,
  nodeLabel,
  cancelling,
  onTakeover,
  onCancel,
  onCompleted,
}: {
  hubUrl: string;
  takeover: TurnTakeoverItem;
  liveOverrideStatus?: BrowserTakeoverRecord["status"];
  liveTakeover?: BrowserTakeoverRecord;
  nodeLabel?: string;
  cancelling: boolean;
  onTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onCancel: (takeoverId: string) => void;
  onCompleted?: (takeoverId: string) => void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const [refreshedThumbUrl, setRefreshedThumbUrl] = useState<string | null>(null);
  const refreshAttemptedRef = useRef<string | null>(null);
  const [escalatedOverride, setEscalatedOverride] = useState<{
    launchMode: BrowserLaunchMode;
    handoffKind: BrowserTakeoverHandoffKind;
  } | null>(null);
  const [completedLocally, setCompletedLocally] = useState(false);
  const [focusingWindow, setFocusingWindow] = useState(false);
  const [completingDirect, setCompletingDirect] = useState(false);
  const [escalatingHeaded, setEscalatingHeaded] = useState(false);
  const [actionFeedback, setActionFeedback] = useState<{
    tone: "ok" | "error" | "info";
    text: string;
  } | null>(null);

  const effectiveStatus = completedLocally
    ? "completed"
    : (liveOverrideStatus ?? liveTakeover?.status ?? takeover.status);
  const statusMeta = getTakeoverStatusMeta(effectiveStatus);
  const effectiveLaunchMode: BrowserLaunchMode | null | undefined =
    escalatedOverride?.launchMode ?? liveTakeover?.launchMode ?? takeover.launchMode;
  const effectiveHandoffKind: BrowserTakeoverHandoffKind | undefined =
    escalatedOverride?.handoffKind ?? liveTakeover?.handoffKind ?? takeover.handoffKind;
  const effectiveAutoResume = Boolean(
    liveTakeover?.autoResumeOnClear ?? takeover.autoResumeOnClear,
  );
  const launchModeMeta = getBrowserLaunchModeMeta(effectiveLaunchMode);
  const isNativeWindowHandoff = effectiveHandoffKind === "native_window";
  const canOfferHeadedEscalation =
    !isNativeWindowHandoff &&
    (effectiveLaunchMode === "headless" || !effectiveLaunchMode);

  const baseThumbUrl = resolveTakeoverThumbnailUrl(
    hubUrl,
    takeover.screenshotArtifactId,
    takeover.screenshotUrl,
  );
  const thumbUrl = refreshedThumbUrl ?? baseThumbUrl;

  useEffect(() => {
    setThumbFailed(false);
    setRefreshedThumbUrl(null);
    refreshAttemptedRef.current = null;
  }, [baseThumbUrl, takeover.screenshotArtifactId]);

  useEffect(() => {
    setEscalatedOverride(null);
    setCompletedLocally(false);
    setActionFeedback(null);
  }, [takeover.takeoverId]);

  const openCanvasTakeover = () =>
    onTakeover?.({
      nodeId: takeover.nodeId || undefined,
      profileId: takeover.profileId || undefined,
      leaseId: takeover.leaseId || undefined,
      takeoverId: takeover.takeoverId,
      mode: "interactive",
    });

  async function handleFocusNativeWindow() {
    if (!takeover.nodeId || !takeover.profileId || focusingWindow) return;
    setFocusingWindow(true);
    setActionFeedback(null);
    try {
      const res = await focusBrowserWindow(
        hubUrl,
        takeover.nodeId,
        takeover.profileId,
        takeover.leaseId ? { leaseId: takeover.leaseId } : {},
      );
      if (res.focused) {
        const msg = "已唤起本机浏览器窗口，请直接在该窗口完成操作。";
        setActionFeedback({ tone: "ok", text: msg });
        toast.success("已唤起本机浏览器窗口");
      } else {
        const msg = res.detail || "未能自动置前窗口，请手动切换到已打开的浏览器窗口。";
        setActionFeedback({ tone: "info", text: msg });
        toast.info(msg);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : "唤起本机浏览器窗口失败";
      setActionFeedback({ tone: "error", text: msg });
      toast.error(msg);
    } finally {
      setFocusingWindow(false);
    }
  }

  async function handleCompleteDirect() {
    if (completingDirect) return;
    setCompletingDirect(true);
    setActionFeedback(null);
    try {
      const res = await completeBrowserTakeover(hubUrl, takeover.takeoverId, {});
      setCompletedLocally(true);
      const msg = res.resumed ? "已完成验证，已交回 Bot 继续执行。" : "已完成浏览器接管。";
      setActionFeedback({ tone: "ok", text: msg });
      toast.success(res.resumed ? "已交回 Bot 继续执行" : "已完成浏览器接管");
      onCompleted?.(takeover.takeoverId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : "交回 Bot 失败";
      setActionFeedback({ tone: "error", text: msg });
      toast.error(msg);
    } finally {
      setCompletingDirect(false);
    }
  }

  async function handleEscalateHeaded() {
    if (!takeover.nodeId || !takeover.profileId || escalatingHeaded) return;
    setEscalatingHeaded(true);
    setActionFeedback(null);
    try {
      const res = await escalateBrowserProfileMode(hubUrl, takeover.nodeId, takeover.profileId, {
        ...(takeover.leaseId ? { leaseId: takeover.leaseId } : {}),
        targetMode: "headed",
        inputMode: "human",
        focusWindow: true,
      });
      setEscalatedOverride({
        launchMode: res.launchMode || "headed",
        handoffKind: "native_window",
      });
      const msg = res.focused
        ? "已切换为有头真窗口并置前显示，可直接在本地浏览器完成验证。"
        : res.detail || "已切换为有头真窗口，请在节点本地浏览器窗口完成验证。";
      setActionFeedback({ tone: "ok", text: msg });
      toast.success(res.focused ? "已切换为有头真窗口并置前" : "已切换为有头真窗口");
    } catch (err) {
      const msg = formatBrowserEscalateError(err);
      setActionFeedback({ tone: "error", text: msg });
      toast.error(msg);
    } finally {
      setEscalatingHeaded(false);
    }
  }

  return (
    <div
      data-testid="browser-takeover-card"
      data-takeover-id={takeover.takeoverId}
      data-status={effectiveStatus}
      data-handoff-kind={effectiveHandoffKind ?? "canvas_stream"}
      style={{
        border: `1px solid ${statusMeta.isOpen ? "var(--status-warn)" : "var(--border-hairline)"}`,
        borderRadius: 10,
        padding: "11px 14px",
        background: statusMeta.isOpen ? "var(--status-warn-bg)" : "var(--bg-subtle)",
        opacity: effectiveStatus === "cancelled" || effectiveStatus === "superseded" ? 0.78 : 1,
        display: "flex",
        flexDirection: "column",
        gap: 8,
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
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 7,
            fontWeight: 600,
            fontSize: 13,
            flexWrap: "wrap",
          }}
        >
          <Globe
            size={15}
            color={statusMeta.isOpen ? "var(--status-warn)" : "var(--text-muted)"}
            style={{ flexShrink: 0 }}
          />
          <span>浏览器人工接管</span>
          {takeover.profileId && (
            <span className="ui-badge mono" title="浏览器登录态档案">
              {takeover.profileId}
            </span>
          )}
          {launchModeMeta && (
            <span
              data-testid="browser-takeover-launch-mode"
              data-launch-mode={launchModeMeta.mode}
              className={`ui-badge ${launchModeMeta.badgeClass}`.trim()}
              title={`浏览器运行模式：${launchModeMeta.label}`}
            >
              {launchModeMeta.label}
            </span>
          )}
          {(nodeLabel || takeover.nodeId) && (
            <span className="mono" style={{ fontSize: 11.5, color: "var(--text-muted)", fontWeight: 400 }}>
              {nodeLabel || takeover.nodeId}
            </span>
          )}
        </span>
        <span className={`ui-badge ${statusMeta.badgeClass}`.trim()}>{statusMeta.label}</span>
      </div>

      {takeover.reason && (
        <div
          style={{
            fontSize: 12.5,
            lineHeight: 1.55,
            color: "var(--text-primary)",
            whiteSpace: "pre-wrap",
            wordBreak: "break-word",
          }}
        >
          {takeover.reason}
        </div>
      )}

      {takeover.hintUrl && (
        <div
          className="mono"
          style={{
            fontSize: 11.5,
            color: "var(--text-muted)",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
          }}
          title={takeover.hintUrl}
        >
          页面：{takeover.hintUrl}
        </div>
      )}

      {thumbUrl && !thumbFailed && (
        <div
          style={{
            borderRadius: 8,
            overflow: "hidden",
            border: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
            maxWidth: 320,
          }}
        >
          <img
            src={thumbUrl}
            alt="待接管浏览器页面缩略图"
            loading="lazy"
            onError={() => {
              const artId = takeover.screenshotArtifactId;
              if (artId && hubUrl && refreshAttemptedRef.current !== artId) {
                refreshAttemptedRef.current = artId;
                void refreshArtifactDownloadUrl(hubUrl, artId).then((fresh) => {
                  if (fresh) {
                    setRefreshedThumbUrl(fresh);
                  } else {
                    setThumbFailed(true);
                  }
                });
                return;
              }
              setThumbFailed(true);
            }}
            style={{
              display: "block",
              width: "100%",
              maxHeight: 160,
              objectFit: "cover",
            }}
          />
        </div>
      )}

      {statusMeta.isOpen && isNativeWindowHandoff && effectiveAutoResume && (
        <div
          data-testid="browser-takeover-auto-resume-hint"
          style={{
            fontSize: 11.5,
            lineHeight: 1.45,
            color: "var(--text-secondary)",
          }}
        >
          在本机浏览器窗口完成验证后，系统将自动检测并恢复 Bot 继续执行。
        </div>
      )}

      {actionFeedback && (
        <div
          data-testid="browser-takeover-action-feedback"
          style={{
            fontSize: 11.5,
            lineHeight: 1.45,
            color:
              actionFeedback.tone === "error"
                ? "var(--status-danger)"
                : actionFeedback.tone === "ok"
                  ? "var(--status-ok)"
                  : "var(--text-secondary)",
          }}
        >
          {actionFeedback.text}
        </div>
      )}

      {!statusMeta.isOpen && (takeover.resolutionNote || takeover.ssoStatus || takeover.resolvedUrl) && (
        <div
          style={{
            display: "flex",
            flexWrap: "wrap",
            gap: 6,
            alignItems: "center",
            fontSize: 11.5,
            color: "var(--text-secondary)",
          }}
        >
          {takeover.ssoStatus && (
            <span
              className={`ui-badge ${takeover.ssoStatus === "healthy" ? "ui-badge-ok" : "ui-badge-warn"}`}
            >
              登录态：{takeover.ssoStatus === "healthy" ? "正常" : takeover.ssoStatus === "expired" ? "过期" : "异常"}
            </span>
          )}
          {takeover.resolutionNote && <span>{takeover.resolutionNote}</span>}
          {takeover.resolvedUrl && (
            <span className="mono" style={{ color: "var(--text-muted)" }}>
              {takeover.resolvedUrl}
            </span>
          )}
        </div>
      )}

      {statusMeta.isOpen && (
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {isNativeWindowHandoff ? (
            <>
              <button
                type="button"
                data-testid="browser-takeover-focus-window"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={focusingWindow || !takeover.nodeId || !takeover.profileId}
                onClick={() => void handleFocusNativeWindow()}
              >
                {focusingWindow ? (
                  <Loader2 size={13} className="nous-spin" />
                ) : (
                  <ExternalLink size={13} />
                )}
                <span>{focusingWindow ? "唤起中..." : "唤起本机浏览器窗口"}</span>
              </button>
              <button
                type="button"
                data-testid="browser-takeover-complete-direct"
                className="ui-btn ui-btn-subtle ui-btn-sm"
                disabled={completingDirect}
                onClick={() => void handleCompleteDirect()}
              >
                {completingDirect ? (
                  <Loader2 size={13} className="nous-spin" />
                ) : (
                  <CheckCircle2 size={13} />
                )}
                <span>{completingDirect ? "交回中..." : "已完成验证，交回 Bot"}</span>
              </button>
              <button
                type="button"
                data-testid="browser-takeover-open-canvas"
                className="ui-btn ui-btn-ghost ui-btn-sm"
                disabled={!onTakeover}
                onClick={openCanvasTakeover}
              >
                <Globe size={13} />
                <span>远程画面接管</span>
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                data-testid="browser-takeover-open-canvas"
                className="ui-btn ui-btn-primary ui-btn-sm"
                disabled={!onTakeover}
                onClick={openCanvasTakeover}
              >
                <Globe size={13} />
                <span>立即接管登录</span>
              </button>
              {canOfferHeadedEscalation && (
                <button
                  type="button"
                  data-testid="browser-takeover-escalate-headed"
                  className="ui-btn ui-btn-subtle ui-btn-sm"
                  disabled={escalatingHeaded || !takeover.nodeId || !takeover.profileId}
                  onClick={() => void handleEscalateHeaded()}
                >
                  {escalatingHeaded ? (
                    <Loader2 size={13} className="nous-spin" />
                  ) : (
                    <Monitor size={13} />
                  )}
                  <span>{escalatingHeaded ? "切换中..." : "切换有头真窗口"}</span>
                </button>
              )}
            </>
          )}
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-sm"
            disabled={cancelling || completingDirect}
            onClick={() => onCancel(takeover.takeoverId)}
          >
            <span>{cancelling ? "取消中..." : "取消"}</span>
          </button>
        </div>
      )}
    </div>
  );
}
