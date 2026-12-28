import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import { Check, Columns2, Layers, Loader2, Send, Sparkles, X } from "lucide-react";
import {
  broadcastSessions,
  type BotSummary,
  type NodeSummary,
  type SessionBroadcastRequestPayload,
  type SessionBroadcastResponse,
  type WorkstreamSummary,
} from "../lib/api.js";
import type { MainRoute, SidebarSection } from "../lib/app-routing.js";
import {
  isImeComposingKeyEvent,
  useImeCompositionGuard,
  type ImeCompositionState,
  type SendShortcutKeyEventLike,
} from "../lib/ime.js";
import { isMacOS } from "../lib/platform.js";
import { dispatchOpenSplitSession } from "../hooks/useCockpitNavigation.js";

export const OPEN_BROADCAST_MODAL_EVENT = "nous:open-broadcast-modal";
export const BROADCAST_MIN_BOTS = 2;
export const BROADCAST_MAX_BOTS = 6;

export function dispatchOpenBroadcastModal(): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(OPEN_BROADCAST_MODAL_EVENT));
}

export function selectTopOnlineBotIds(
  bots: readonly BotSummary[],
  nodeById: ReadonlyMap<string, NodeSummary>,
  count = 2,
): string[] {
  const limit = Math.max(0, Math.min(BROADCAST_MAX_BOTS, Math.trunc(count)));
  return bots
    .filter((bot) => nodeById.get(bot.defaultNodeId)?.status === "online")
    .slice(0, limit)
    .map((bot) => bot.id);
}

export function toggleBroadcastBotSelection(
  currentIds: readonly string[],
  botId: string,
  maxCount = BROADCAST_MAX_BOTS,
): string[] {
  if (currentIds.includes(botId)) {
    return currentIds.filter((id) => id !== botId);
  }
  if (currentIds.length >= maxCount) {
    return [...currentIds];
  }
  return [...currentIds, botId];
}

export function canSubmitBroadcast(params: {
  selectedBotIds: readonly string[];
  prompt: string;
  submitting?: boolean;
}): boolean {
  if (params.submitting) return false;
  return (
    params.selectedBotIds.length >= BROADCAST_MIN_BOTS &&
    params.selectedBotIds.length <= BROADCAST_MAX_BOTS &&
    params.prompt.trim().length > 0
  );
}

export function shouldTriggerBroadcastSubmitKey(
  e: SendShortcutKeyEventLike,
  imeState?: ImeCompositionState,
): boolean {
  if (isImeComposingKeyEvent(e, imeState)) return false;
  return e.key === "Enter" && Boolean((e.metaKey || e.ctrlKey) && !e.altKey);
}

export interface ExecuteBroadcastSubmissionParams {
  hubUrl: string;
  payload: SessionBroadcastRequestPayload;
  autoSplit: boolean;
  idempotencyKey?: string;
  broadcastFn?: typeof broadcastSessions;
  refreshSessions: () => Promise<void>;
  refreshWorkstreams?: () => Promise<void>;
  navigateToSession: (sessionId: string) => Promise<boolean>;
  openSplitSession?: (sessionId: string) => void;
  notifySuccess?: (
    message: string,
    opts?: { description?: string; action?: { label: string; onClick: () => void } },
  ) => void;
  notifyWarning?: (message: string, opts?: { description?: string }) => void;
}

export async function executeBroadcastSubmission(
  params: ExecuteBroadcastSubmissionParams,
): Promise<SessionBroadcastResponse> {
  const callBroadcast = params.broadcastFn ?? broadcastSessions;
  const openSplit = params.openSplitSession ?? dispatchOpenSplitSession;
  const notifySuccess =
    params.notifySuccess ??
    ((msg, opts) => {
      toast.success(msg, opts);
    });
  const notifyWarning =
    params.notifyWarning ??
    ((msg, opts) => {
      toast.warning(msg, opts);
    });

  const res = await callBroadcast(params.hubUrl, params.payload, {
    idempotencyKey: params.idempotencyKey,
  });

  await params.refreshSessions();
  if (params.payload.workstreamId && params.refreshWorkstreams) {
    void params.refreshWorkstreams();
  }

  const first = res.created[0];
  const second = res.created[1];
  const extra = res.created.slice(2);

  if (first) {
    const navigated = await params.navigateToSession(first.sessionId);
    if (navigated && params.autoSplit && second) {
      openSplit(second.sessionId);
    }
  }

  if (res.created.length > 0) {
    if (extra.length > 0) {
      const extraLabel = extra.map((item) => item.botName).join("、");
      const third = extra[0]!;
      notifySuccess(`已向 ${res.created.length} 个 Bot 并发派发`, {
        description: `其余 ${extra.length} 个会话已创建：${extraLabel}`,
        action: {
          label: `打开 ${third.botName}`,
          onClick: () => {
            if (params.autoSplit) {
              openSplit(third.sessionId);
            } else {
              void params.navigateToSession(third.sessionId);
            }
          },
        },
      });
    } else if (params.autoSplit && first && second) {
      notifySuccess(`已开启双栏分屏对比：${first.botName} vs ${second.botName}`);
    } else {
      notifySuccess(`已向 ${res.created.length} 个 Bot 并发派发任务`);
    }
  }

  if (res.errors.length > 0) {
    const summary = res.errors
      .map((err) => `${err.botName ?? err.botId}: ${err.error}`)
      .join("；");
    notifyWarning(`有 ${res.errors.length} 个 Bot 派发失败`, {
      description: summary,
    });
  }

  return res;
}

export interface MultiBotBroadcastModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  bots: BotSummary[];
  nodes: NodeSummary[];
  workstreams: WorkstreamSummary[];
  onNavigateGuarded: (
    next: MainRoute,
    opts?: { highlightTurnIndex?: number | null; sidebarSection?: SidebarSection | null },
  ) => Promise<boolean>;
  onRefreshSessions: () => Promise<void>;
  onRefreshWorkstreams: () => Promise<void>;
}

export function MultiBotBroadcastModal({
  open,
  onOpenChange,
  hubUrl,
  bots,
  nodes,
  workstreams,
  onNavigateGuarded,
  onRefreshSessions,
  onRefreshWorkstreams,
}: MultiBotBroadcastModalProps) {
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const activeWorkstreams = useMemo(
    () => workstreams.filter((w) => w.status === "active"),
    [workstreams],
  );
  const onlineBotIds = useMemo(
    () => selectTopOnlineBotIds(bots, nodeById, BROADCAST_MAX_BOTS),
    [bots, nodeById],
  );

  const [selectedBotIds, setSelectedBotIds] = useState<string[]>([]);
  const [title, setTitle] = useState("");
  const [workstreamId, setWorkstreamId] = useState("");
  const [prompt, setPrompt] = useState("");
  const [autoSplit, setAutoSplit] = useState(true);
  const [submitting, setSubmitting] = useState(false);

  const idempotencyKeyRef = useRef<string>("");
  const titleIme = useImeCompositionGuard();
  const promptIme = useImeCompositionGuard();
  const modKeyLabel = isMacOS() ? "⌘" : "Ctrl";

  // Reset form state cleanly on open/close
  useEffect(() => {
    if (!open) {
      setSelectedBotIds([]);
      setTitle("");
      setWorkstreamId("");
      setPrompt("");
      setAutoSplit(true);
      setSubmitting(false);
      idempotencyKeyRef.current = "";
      return;
    }
    idempotencyKeyRef.current = `web_bcast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const preselected = selectTopOnlineBotIds(bots, nodeById, 2);
    if (preselected.length >= BROADCAST_MIN_BOTS) {
      setSelectedBotIds(preselected);
    } else if (bots.length >= BROADCAST_MIN_BOTS) {
      setSelectedBotIds(bots.slice(0, 2).map((b) => b.id));
    } else {
      setSelectedBotIds(bots.map((b) => b.id));
    }
  }, [open, bots, nodeById]);

  const canSubmit = canSubmitBroadcast({ selectedBotIds, prompt, submitting });

  async function submitBroadcast(): Promise<void> {
    if (!canSubmit) return;
    if (titleIme.isRecentlyComposing() || promptIme.isRecentlyComposing()) {
      return;
    }
    setSubmitting(true);
    try {
      const payload: SessionBroadcastRequestPayload = {
        botIds: selectedBotIds,
        prompt: prompt.trim(),
        ...(title.trim() ? { title: title.trim() } : {}),
        ...(workstreamId ? { workstreamId } : {}),
      };
      const res = await executeBroadcastSubmission({
        hubUrl,
        payload,
        autoSplit,
        idempotencyKey: idempotencyKeyRef.current || undefined,
        refreshSessions: onRefreshSessions,
        refreshWorkstreams: onRefreshWorkstreams,
        navigateToSession: (sessionId) =>
          onNavigateGuarded({ kind: "session", sessionId }, { highlightTurnIndex: null }),
      });
      if (res.created.length > 0) {
        onOpenChange(false);
      } else {
        idempotencyKeyRef.current = `web_bcast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      }
    } catch (err) {
      idempotencyKeyRef.current = `web_bcast_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      toast.error(err instanceof Error ? err.message : "多 Bot 并发派发失败");
    } finally {
      setSubmitting(false);
    }
  }

  function handleFormSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitBroadcast();
  }

  const selectionIndexMap = useMemo(() => {
    const map = new Map<string, number>();
    selectedBotIds.forEach((id, idx) => map.set(id, idx + 1));
    return map;
  }, [selectedBotIds]);

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="multi-bot-broadcast-modal"
          style={{ width: "min(640px, calc(100vw - 24px))" }}
        >
          <div
            style={{
              display: "flex",
              alignItems: "flex-start",
              justifyContent: "space-between",
              gap: 12,
              marginBottom: 14,
            }}
          >
            <div>
              <Dialog.Title
                style={{
                  margin: 0,
                  fontSize: 16,
                  fontWeight: 650,
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                }}
              >
                <Columns2 size={16} color="var(--accent-primary)" />
                <span>多 Bot 并发派发 / A-B 对比</span>
              </Dialog.Title>
              <Dialog.Description
                style={{
                  margin: "4px 0 0",
                  fontSize: 12,
                  color: "var(--text-muted)",
                }}
              >
                选择 2–6 个 Bot 同时执行同一提示词，独立创建会话并即时并排对比推理与输出。
              </Dialog.Description>
            </div>
            <Dialog.Close asChild>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                aria-label="关闭"
                data-testid="broadcast-close-btn"
              >
                <X size={15} />
              </button>
            </Dialog.Close>
          </div>

          <form
            onSubmit={handleFormSubmit}
            style={{ display: "flex", flexDirection: "column", gap: 14 }}
          >
            {/* Bot multi-select cards + presets */}
            <div>
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  marginBottom: 8,
                  flexWrap: "wrap",
                }}
              >
                <span style={{ fontSize: 12, fontWeight: 600 }}>
                  选择目标 Bot{" "}
                  <span
                    className="mono"
                    data-testid="broadcast-selected-count"
                    style={{
                      fontWeight: 500,
                      color:
                        selectedBotIds.length < BROADCAST_MIN_BOTS
                          ? "var(--status-warn)"
                          : "var(--text-muted)",
                    }}
                  >
                    ({selectedBotIds.length}/{BROADCAST_MAX_BOTS}，至少选 {BROADCAST_MIN_BOTS} 个)
                  </span>
                </span>
                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="broadcast-preset-top2-online"
                    disabled={onlineBotIds.length === 0}
                    onClick={() => setSelectedBotIds(selectTopOnlineBotIds(bots, nodeById, 2))}
                  >
                    <Sparkles size={11} />
                    <span>选前 2 个在线 Bot</span>
                  </button>
                  {onlineBotIds.length > 2 && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      data-testid="broadcast-preset-all-online"
                      onClick={() => setSelectedBotIds(onlineBotIds)}
                    >
                      <span>选全部在线 ({onlineBotIds.length})</span>
                    </button>
                  )}
                  {selectedBotIds.length > 0 && (
                    <button
                      type="button"
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      data-testid="broadcast-clear-selection"
                      onClick={() => setSelectedBotIds([])}
                    >
                      <span>清空</span>
                    </button>
                  )}
                </div>
              </div>

              {bots.length < BROADCAST_MIN_BOTS ? (
                <div
                  style={{
                    padding: "12px 14px",
                    borderRadius: "var(--radius-md)",
                    border: "1px dashed var(--border-strong)",
                    background: "var(--bg-subtle)",
                    fontSize: 12.5,
                    color: "var(--text-muted)",
                  }}
                >
                  当前仅有 {bots.length} 个 Bot，至少需要 {BROADCAST_MIN_BOTS} 个 Bot 才能发起并发对比。
                </div>
              ) : (
                <div
                  data-testid="broadcast-bot-grid"
                  style={{
                    display: "grid",
                    gridTemplateColumns: "repeat(auto-fill, minmax(175px, 1fr))",
                    gap: 8,
                    maxHeight: 204,
                    overflowY: "auto",
                    paddingRight: 2,
                  }}
                >
                  {bots.map((bot) => {
                    const orderIdx = selectionIndexMap.get(bot.id) ?? 0;
                    const selected = orderIdx > 0;
                    const atCap = !selected && selectedBotIds.length >= BROADCAST_MAX_BOTS;
                    const node = nodeById.get(bot.defaultNodeId);
                    const isOnline = node?.status === "online";
                    const paneHint =
                      autoSplit && orderIdx === 1
                        ? "主窗格"
                        : autoSplit && orderIdx === 2
                          ? "分屏"
                          : orderIdx > 0
                            ? `#${orderIdx}`
                            : null;

                    return (
                      <button
                        key={bot.id}
                        type="button"
                        data-testid={`broadcast-bot-card-${bot.id}`}
                        data-selected={selected ? "true" : "false"}
                        aria-pressed={selected}
                        disabled={atCap}
                        onClick={() =>
                          setSelectedBotIds((prev) => toggleBroadcastBotSelection(prev, bot.id))
                        }
                        style={{
                          textAlign: "left",
                          padding: "9px 10px",
                          borderRadius: "var(--radius-md)",
                          border: selected
                            ? "1.5px solid var(--accent-primary)"
                            : "1px solid var(--border-hairline)",
                          background: selected
                            ? "color-mix(in srgb, var(--accent-primary) 8%, var(--bg-surface))"
                            : "var(--bg-surface)",
                          cursor: atCap ? "not-allowed" : "pointer",
                          opacity: atCap ? 0.5 : 1,
                          display: "flex",
                          flexDirection: "column",
                          gap: 4,
                          transition:
                            "border-color var(--duration-fast) ease, background-color var(--duration-fast) ease",
                        }}
                      >
                        <div
                          style={{
                            display: "flex",
                            alignItems: "center",
                            justifyContent: "space-between",
                            gap: 6,
                            width: "100%",
                          }}
                        >
                          <span
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              minWidth: 0,
                            }}
                          >
                            <span
                              className={`status-dot ${isOnline ? "online" : "offline"}`}
                              style={{ width: 6, height: 6, flexShrink: 0 }}
                              title={isOnline ? "节点在线" : "节点离线"}
                            />
                            <span
                              style={{
                                fontSize: 12.5,
                                fontWeight: 600,
                                color: "var(--text-primary)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                            >
                              {bot.name}
                            </span>
                          </span>
                          {selected ? (
                            <span
                              className="ui-badge ui-badge-accent"
                              style={{
                                fontSize: 10,
                                padding: "0 5px",
                                display: "inline-flex",
                                alignItems: "center",
                                gap: 3,
                                flexShrink: 0,
                              }}
                            >
                              <Check size={10} />
                              <span>{paneHint}</span>
                            </span>
                          ) : null}
                        </div>
                        <div
                          className="mono"
                          style={{
                            fontSize: 11,
                            color: "var(--text-muted)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                          }}
                        >
                          {bot.defaultModel}
                          {bot.defaultEffort ? ` · ${bot.defaultEffort}` : ""}
                        </div>
                      </button>
                    );
                  })}
                </div>
              )}
            </div>

            {/* Optional title + optional Workstream binding */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label
                  htmlFor="broadcast-title-input"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  对比标题（可选）
                </label>
                <input
                  id="broadcast-title-input"
                  data-testid="broadcast-title-input"
                  className="ui-input"
                  placeholder="例如：架构方案 A/B 对比"
                  maxLength={160}
                  value={title}
                  onChange={(e) => setTitle(e.target.value)}
                  {...titleIme.compositionProps}
                  onKeyDown={(e) => {
                    titleIme.blockPostCompositionFormEnter(e);
                  }}
                />
              </div>
              <div>
                <label
                  htmlFor="broadcast-workstream-select"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 12,
                    fontWeight: 600,
                    marginBottom: 4,
                  }}
                >
                  <Layers size={12} color="var(--text-muted)" />
                  <span>关联需求 / Workstream（可选）</span>
                </label>
                <select
                  id="broadcast-workstream-select"
                  data-testid="broadcast-workstream-select"
                  className="ui-select"
                  value={workstreamId}
                  onChange={(e) => setWorkstreamId(e.target.value)}
                >
                  <option value="">不关联需求</option>
                  {activeWorkstreams.map((ws) => (
                    <option key={ws.id} value={ws.id}>
                      {ws.title}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* Multiline prompt editor (CJK IME safe) */}
            <div>
              <label
                htmlFor="broadcast-prompt-input"
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  fontSize: 12,
                  fontWeight: 600,
                  marginBottom: 4,
                }}
              >
                <span>并发提示词</span>
                <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-faint)" }}>
                  {modKeyLabel}+Enter 发送
                </span>
              </label>
              <textarea
                id="broadcast-prompt-input"
                data-testid="broadcast-prompt-input"
                className="ui-textarea"
                rows={4}
                placeholder="输入要同时发给所选 Bot 的问题或任务描述..."
                value={prompt}
                onChange={(e) => setPrompt(e.target.value)}
                {...promptIme.compositionProps}
                onKeyDown={(e) => {
                  if (promptIme.isImeEnterOrComposing(e)) return;
                  if (shouldTriggerBroadcastSubmitKey(e)) {
                    e.preventDefault();
                    void submitBroadcast();
                  }
                }}
                style={{ width: "100%", resize: "vertical", minHeight: 92 }}
              />
            </div>

            {/* Auto Split-View toggle */}
            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                fontSize: 12.5,
                color: "var(--text-primary)",
                cursor: "pointer",
                userSelect: "none",
              }}
            >
              <input
                type="checkbox"
                data-testid="broadcast-auto-split-toggle"
                checked={autoSplit}
                onChange={(e) => setAutoSplit(e.target.checked)}
              />
              <span>发送后自动双栏分屏对比（前两个 Bot）</span>
            </label>

            {/* Footer Actions */}
            <div
              style={{
                display: "flex",
                alignItems: "center",
                justifyContent: "flex-end",
                gap: 8,
                paddingTop: 4,
                borderTop: "1px solid var(--border-hairline)",
              }}
            >
              <Dialog.Close asChild>
                <button type="button" className="ui-btn ui-btn-ghost" disabled={submitting}>
                  取消
                </button>
              </Dialog.Close>
              <button
                type="submit"
                className="ui-btn ui-btn-primary"
                data-testid="broadcast-submit-btn"
                disabled={!canSubmit}
              >
                {submitting ? (
                  <Loader2 size={14} className="animate-spin" />
                ) : (
                  <Send size={13} />
                )}
                <span>
                  {submitting
                    ? "正在派发..."
                    : `并发派发 (${selectedBotIds.length} 个 Bot)`}
                </span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
