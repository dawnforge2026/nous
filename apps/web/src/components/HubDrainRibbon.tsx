import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";
import { AlertTriangle, Loader2, Play } from "lucide-react";
import {
  exitHubDrainMode,
  fetchHubDrainStatus,
  HubApiError,
  type LifecycleDrainStatusResponse,
} from "../lib/api.js";

export const HUB_DRAIN_CHANGED_EVENT = "nous:hub-drain-changed";

export function dispatchHubDrainChanged(status?: LifecycleDrainStatusResponse | null): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(HUB_DRAIN_CHANGED_EVENT, { detail: status ?? null }));
}

export interface HubDrainRibbonProps {
  hubUrl: string;
  /** Optional initial status for SSR / unit tests. */
  initialStatus?: LifecycleDrainStatusResponse | null;
}

export function HubDrainRibbon({ hubUrl, initialStatus }: HubDrainRibbonProps) {
  const [status, setStatus] = useState<LifecycleDrainStatusResponse | null>(
    () => initialStatus ?? null,
  );
  const [unsupported, setUnsupported] = useState(false);
  const [undraining, setUndraining] = useState(false);

  const pollStatus = useCallback(
    async (signal?: AbortSignal) => {
      if (!hubUrl) return;
      try {
        const res = await fetchHubDrainStatus(hubUrl, { signal });
        if (!signal?.aborted) {
          setUnsupported(false);
          setStatus(res);
        }
      } catch (err) {
        if (signal?.aborted) return;
        // Gracefully ignore 404 on older Hubs that do not expose `/api/v1/lifecycle/drain`
        if (err instanceof HubApiError && err.status === 404) {
          setUnsupported(true);
          setStatus(null);
        }
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    setUnsupported(false);
    if (initialStatus !== undefined) return;
    setStatus(null);
    const ctrl = new AbortController();
    void pollStatus(ctrl.signal);
    return () => ctrl.abort();
  }, [hubUrl, initialStatus, pollStatus]);

  useEffect(() => {
    if (typeof window === "undefined") return undefined;
    const onChanged = (evt: Event) => {
      const detail = (evt as CustomEvent<LifecycleDrainStatusResponse | null>).detail;
      if (detail && typeof detail.draining === "boolean") {
        setUnsupported(false);
        setStatus(detail);
      } else {
        void pollStatus();
      }
    };
    window.addEventListener(HUB_DRAIN_CHANGED_EVENT, onChanged);
    return () => window.removeEventListener(HUB_DRAIN_CHANGED_EVENT, onChanged);
  }, [pollStatus]);

  useEffect(() => {
    if (!hubUrl || unsupported || initialStatus !== undefined) return undefined;
    const intervalMs = status?.draining ? 4_000 : 20_000;
    const timer = window.setInterval(() => {
      void pollStatus();
    }, intervalMs);
    return () => window.clearInterval(timer);
  }, [hubUrl, unsupported, initialStatus, status?.draining, pollStatus]);

  async function handleUndrain() {
    if (!hubUrl || undraining) return;
    setUndraining(true);
    try {
      const res = await exitHubDrainMode(hubUrl);
      const next: LifecycleDrainStatusResponse = {
        ok: true,
        draining: false,
        drained: true,
        reason: null,
        startedAt: null,
        autoUndrainAt: null,
        activeJobs: [],
        queuedTurns: 0,
      };
      setStatus(next);
      dispatchHubDrainChanged(next);
      toast.success(
        res.resumedQueuedTurns > 0
          ? `已取消 Hub 排空模式，正在恢复 ${res.resumedQueuedTurns} 个排队回合`
          : "已取消 Hub 排空模式，恢复正常调度",
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消排空模式失败");
    } finally {
      setUndraining(false);
    }
  }

  if (unsupported || !status?.draining) return null;

  const activeCount = Array.isArray(status.activeJobs) ? status.activeJobs.length : 0;

  return (
    <div
      role="status"
      data-testid="hub-drain-ribbon"
      style={{
        flexShrink: 0,
        padding: "6px 14px",
        background: "var(--status-warn-bg)",
        borderBottom: "1px solid color-mix(in srgb, var(--status-warn) 35%, var(--border-hairline))",
        color: "var(--status-warn)",
        fontSize: 12,
        display: "flex",
        alignItems: "center",
        justifyContent: "space-between",
        gap: 10,
      }}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: 7, minWidth: 0 }}>
        <AlertTriangle size={13} style={{ flexShrink: 0 }} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          <strong>Hub 正在排空维护</strong> · 剩余 {activeCount} 个运行中会话
          {status.queuedTurns > 0 ? ` · ${status.queuedTurns} 个排队回合待恢复` : ""}
          {status.reason ? ` (${status.reason})` : ""}
        </span>
      </span>
      <button
        type="button"
        data-testid="hub-drain-ribbon-undrain-btn"
        className="ui-btn ui-btn-xs"
        style={{
          height: 22,
          padding: "0 8px",
          fontSize: 11.5,
          flexShrink: 0,
        }}
        disabled={undraining}
        onClick={() => void handleUndrain()}
      >
        {undraining ? <Loader2 size={11} className="animate-spin" /> : <Play size={11} />}
        <span>取消排空</span>
      </button>
    </div>
  );
}
