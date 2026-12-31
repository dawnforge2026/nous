import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  clearSessionQueue,
  deleteQueuedTurn,
  enqueueSessionTurn,
  fetchSessionQueue,
  isAbortError,
  promoteQueuedTurnToSteer,
  resumeSessionQueue,
  updateQueuedTurn,
  type SessionQueueState,
  type UploadedArtifactRef,
} from "../../lib/api.js";

export type QueuedTurnItem = SessionQueueState["items"][number];

export const SESSION_QUEUE_UPDATED_EVENT = "nous:session-queue-updated";
export const COMPOSER_BUSY_MODE_STORAGE_KEY = "nous:composer-busy-mode";
export const COMPOSER_BUSY_MODE_CHANGED_EVENT = "nous:composer-busy-mode-changed";

export type ComposerBusySendMode = "queue" | "steer";

export interface SessionQueueUpdatedEventDetail {
  sessionId: string;
  queue: SessionQueueState;
}

export function dispatchSessionQueueUpdatedEvent(detail: SessionQueueUpdatedEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SessionQueueUpdatedEventDetail>(SESSION_QUEUE_UPDATED_EVENT, { detail }),
  );
}

export function loadComposerBusySendMode(): ComposerBusySendMode {
  if (typeof window === "undefined") return "queue";
  try {
    const raw = window.localStorage.getItem(COMPOSER_BUSY_MODE_STORAGE_KEY);
    return raw === "steer" ? "steer" : "queue";
  } catch {
    return "queue";
  }
}

export function saveComposerBusySendMode(mode: ComposerBusySendMode): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(COMPOSER_BUSY_MODE_STORAGE_KEY, mode);
  } catch {
    // ignore storage quota / private mode failures
  }
  window.dispatchEvent(
    new CustomEvent<{ mode: ComposerBusySendMode }>(COMPOSER_BUSY_MODE_CHANGED_EVENT, {
      detail: { mode },
    }),
  );
}

/**
 * Live-synced hook subscribing to the user's Settings preference for default busy-send behavior
 * (`"queue"` default vs `"steer"`), shared across Main Composer, SideChat, and SettingsView.
 */
export function useComposerBusySendMode(): [ComposerBusySendMode, (mode: ComposerBusySendMode) => void] {
  const [mode, setModeState] = useState<ComposerBusySendMode>(() => loadComposerBusySendMode());

  useEffect(() => {
    if (typeof window === "undefined") return;
    const onChanged = (evt: Event) => {
      const detail = (evt as CustomEvent<{ mode?: unknown }>).detail;
      if (detail?.mode === "steer" || detail?.mode === "queue") {
        setModeState(detail.mode);
      } else {
        setModeState(loadComposerBusySendMode());
      }
    };
    const onStorage = (evt: StorageEvent) => {
      if (!evt.key || evt.key === COMPOSER_BUSY_MODE_STORAGE_KEY) {
        setModeState(loadComposerBusySendMode());
      }
    };
    window.addEventListener(COMPOSER_BUSY_MODE_CHANGED_EVENT, onChanged);
    window.addEventListener("storage", onStorage);
    return () => {
      window.removeEventListener(COMPOSER_BUSY_MODE_CHANGED_EVENT, onChanged);
      window.removeEventListener("storage", onStorage);
    };
  }, []);

  const setMode = useCallback((next: ComposerBusySendMode) => {
    setModeState(next);
    saveComposerBusySendMode(next);
  }, []);

  return [mode, setMode];
}

function emptyQueue(sessionId: string): SessionQueueState {
  return { sessionId, paused: false, pauseReason: null, items: [] };
}

export interface UseSessionQueueParams {
  hubUrl: string;
  sessionId: string;
  effectiveCwd?: string;
  supportsSteer?: boolean;
  active?: boolean;
  reconnectTick?: number;
  onRefresh?: () => void;
}

export function useSessionQueue({
  hubUrl,
  sessionId,
  effectiveCwd,
  supportsSteer = false,
  active = true,
  reconnectTick = 0,
  onRefresh,
}: UseSessionQueueParams) {
  const [queue, setQueue] = useState<SessionQueueState>(() => emptyQueue(sessionId));
  const [busySendMode, setBusySendMode] = useComposerBusySendMode();
  const [busyItemId, setBusyItemId] = useState<string | null>(null);
  const [resuming, setResuming] = useState(false);
  const [clearing, setClearing] = useState(false);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;

  // Hydrate queue state from Hub whenever active session or WS reconnect changes
  useEffect(() => {
    setQueue(emptyQueue(sessionId));
    if (!active || !hubUrl || !sessionId) return;
    const ctrl = new AbortController();
    void fetchSessionQueue(hubUrl, sessionId, ctrl.signal)
      .then((res) => {
        if (sessionIdRef.current === sessionId && res?.queue) {
          setQueue(res.queue);
        }
      })
      .catch((err) => {
        if (!isAbortError(err)) {
          // keep empty fallback cleanly without noisy toasts on deleted/offline sessions
        }
      });
    return () => ctrl.abort();
  }, [active, hubUrl, sessionId, reconnectTick]);

  // Live WebSocket updates via lightweight CustomEvent
  useEffect(() => {
    if (typeof window === "undefined" || !active) return;
    const onQueueUpdated = (evt: Event) => {
      const detail = (evt as CustomEvent<SessionQueueUpdatedEventDetail>).detail;
      if (!detail?.queue || detail.sessionId !== sessionIdRef.current) return;
      setQueue(detail.queue);
    };
    window.addEventListener(SESSION_QUEUE_UPDATED_EVENT, onQueueUpdated);
    return () => window.removeEventListener(SESSION_QUEUE_UPDATED_EVENT, onQueueUpdated);
  }, [active]);

  const handleEnqueueTurn = useCallback(
    async (userPrompt: string, artifacts?: UploadedArtifactRef[]) => {
      const targetSid = sessionIdRef.current;
      const res = await enqueueSessionTurn(hubUrl, targetSid, {
        userPrompt,
        ...(artifacts && artifacts.length > 0 ? { artifacts } : {}),
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        dispatchIfIdle: true,
      });
      if (sessionIdRef.current === targetSid && res.queue) {
        setQueue(res.queue);
      }
      if (res.dispatched) {
        onRefresh?.();
      }
      return res;
    },
    [hubUrl, effectiveCwd, onRefresh],
  );

  const handleEditQueuedTurn = useCallback(
    async (itemId: string, userPrompt: string) => {
      const targetSid = sessionIdRef.current;
      const clean = userPrompt.trim();
      if (!clean) return;
      setBusyItemId(itemId);
      try {
        const res = await updateQueuedTurn(hubUrl, targetSid, itemId, { userPrompt: clean });
        if (sessionIdRef.current === targetSid && res.queue) {
          setQueue(res.queue);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新排队指令失败");
      } finally {
        setBusyItemId(null);
      }
    },
    [hubUrl],
  );

  const handleMoveQueuedTurn = useCallback(
    async (itemId: string, nextPosition: number) => {
      const targetSid = sessionIdRef.current;
      setBusyItemId(itemId);
      try {
        const res = await updateQueuedTurn(hubUrl, targetSid, itemId, { position: nextPosition });
        if (sessionIdRef.current === targetSid && res.queue) {
          setQueue(res.queue);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "调整队列顺序失败");
      } finally {
        setBusyItemId(null);
      }
    },
    [hubUrl],
  );

  const handleDeleteQueuedTurn = useCallback(
    async (itemId: string) => {
      const targetSid = sessionIdRef.current;
      setBusyItemId(itemId);
      try {
        const res = await deleteQueuedTurn(hubUrl, targetSid, itemId);
        if (sessionIdRef.current === targetSid && res.queue) {
          setQueue(res.queue);
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "移除排队指令失败");
      } finally {
        setBusyItemId(null);
      }
    },
    [hubUrl],
  );

  const handlePopQueuedTurn = useCallback(
    async (item: QueuedTurnItem): Promise<boolean> => {
      const targetSid = sessionIdRef.current;
      setBusyItemId(item.id);
      try {
        const res = await deleteQueuedTurn(hubUrl, targetSid, item.id);
        if (sessionIdRef.current === targetSid && res.queue) {
          setQueue(res.queue);
        }
        return true;
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "拉回排队指令失败");
        return false;
      } finally {
        setBusyItemId(null);
      }
    },
    [hubUrl],
  );

  const handleClearQueue = useCallback(async () => {
    const targetSid = sessionIdRef.current;
    setClearing(true);
    try {
      const res = await clearSessionQueue(hubUrl, targetSid);
      if (sessionIdRef.current === targetSid && res.queue) {
        setQueue(res.queue);
      }
      toast.info("已清空待发队列");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清空队列失败");
    } finally {
      setClearing(false);
    }
  }, [hubUrl]);

  const handleResumeQueue = useCallback(async () => {
    const targetSid = sessionIdRef.current;
    setResuming(true);
    try {
      const res = await resumeSessionQueue(
        hubUrl,
        targetSid,
        effectiveCwd ? { cwd: effectiveCwd } : undefined,
      );
      if (sessionIdRef.current === targetSid && res.queue) {
        setQueue(res.queue);
      }
      toast.success(res.dispatched ? "已继续执行队列中的下一条指令" : "队列已恢复");
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "恢复队列失败");
    } finally {
      setResuming(false);
    }
  }, [hubUrl, effectiveCwd, onRefresh]);

  const handlePromoteToSteer = useCallback(
    async (itemId: string) => {
      const targetSid = sessionIdRef.current;
      setBusyItemId(itemId);
      try {
        const res = await promoteQueuedTurnToSteer(
          hubUrl,
          targetSid,
          itemId,
          supportsSteer ? undefined : { strategy: "interrupt" },
        );
        if (sessionIdRef.current === targetSid && res.queue) {
          setQueue(res.queue);
        }
        if (res.delivered) {
          toast.success(
            res.mode === "cancel_redirect"
              ? "已打断当前步骤并立即执行该指令（保留上下文）"
              : res.mode === "prompt_followup"
                ? "已转为本轮结束后立即执行"
                : "已将该排队指令立即插话注入当前运行轮次",
          );
          onRefresh?.();
        } else {
          toast.warning("当前轮次未接受插话，指令已保留在队列首位");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "立即插话失败");
      } finally {
        setBusyItemId(null);
      }
    },
    [hubUrl, onRefresh, supportsSteer],
  );

  return {
    queue,
    busySendMode,
    setBusySendMode,
    busyItemId,
    resuming,
    clearing,
    handleEnqueueTurn,
    handleEditQueuedTurn,
    handleMoveQueuedTurn,
    handleDeleteQueuedTurn,
    handlePopQueuedTurn,
    handleClearQueue,
    handleResumeQueue,
    handlePromoteToSteer,
  };
}

/**
 * Pulls a queued turn back into a composer input (via chip Edit click or empty-input ArrowUp recall).
 */
export function useQueuedTurnComposerRecall(params: {
  items: readonly QueuedTurnItem[];
  popItem: (item: QueuedTurnItem) => Promise<boolean>;
  getCurrentPrompt: () => string;
  applyPrompt: (next: string) => void;
  focusInput: () => void;
}) {
  const { items, popItem, getCurrentPrompt, applyPrompt, focusInput } = params;
  const pullToComposer = useCallback(
    async (item: QueuedTurnItem) => {
      if (!(await popItem(item))) return;
      const existing = getCurrentPrompt().trim();
      applyPrompt(existing ? `${item.userPrompt}\n${existing}` : item.userPrompt);
      focusInput();
    },
    [applyPrompt, focusInput, getCurrentPrompt, popItem],
  );
  const recallLastQueued = useCallback(() => {
    const last = items[items.length - 1];
    if (last) void pullToComposer(last);
  }, [items, pullToComposer]);
  return { pullToComposer, recallLastQueued };
}
