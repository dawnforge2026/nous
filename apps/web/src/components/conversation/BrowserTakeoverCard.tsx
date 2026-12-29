import { useEffect, useRef, useState } from "react";
import { Globe } from "lucide-react";
import { refreshArtifactDownloadUrl, type BrowserTakeoverRecord } from "../../lib/api.js";
import {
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
  nodeLabel,
  cancelling,
  onTakeover,
  onCancel,
}: {
  hubUrl: string;
  takeover: TurnTakeoverItem;
  liveOverrideStatus?: BrowserTakeoverRecord["status"];
  nodeLabel?: string;
  cancelling: boolean;
  onTakeover?: (params: BrowserTakeoverRouteParams) => void;
  onCancel: (takeoverId: string) => void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const [refreshedThumbUrl, setRefreshedThumbUrl] = useState<string | null>(null);
  const refreshAttemptedRef = useRef<string | null>(null);
  const effectiveStatus = liveOverrideStatus ?? takeover.status;
  const statusMeta = getTakeoverStatusMeta(effectiveStatus);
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

  return (
    <div
      data-testid="browser-takeover-card"
      data-takeover-id={takeover.takeoverId}
      data-status={effectiveStatus}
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
          <button
            type="button"
            className="ui-btn ui-btn-primary ui-btn-sm"
            disabled={!onTakeover}
            onClick={() =>
              onTakeover?.({
                nodeId: takeover.nodeId || undefined,
                profileId: takeover.profileId || undefined,
                leaseId: takeover.leaseId || undefined,
                takeoverId: takeover.takeoverId,
                mode: "interactive",
              })
            }
          >
            <Globe size={13} />
            <span>立即接管登录</span>
          </button>
          <button
            type="button"
            className="ui-btn ui-btn-danger-ghost ui-btn-sm"
            disabled={cancelling}
            onClick={() => onCancel(takeover.takeoverId)}
          >
            <span>{cancelling ? "取消中..." : "取消"}</span>
          </button>
        </div>
      )}
    </div>
  );
}
