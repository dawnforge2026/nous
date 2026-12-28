import { useEffect, useMemo, useRef, useState } from "react";
import * as Dialog from "@radix-ui/react-dialog";
import { toast } from "sonner";
import {
  Columns2,
  EyeOff,
  FolderGit2,
  GitFork,
  Layers,
  Loader2,
  Plus,
  Send,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  broadcastSessions,
  fetchProviderCatalog,
  fetchProviderQuota,
  forkSessionToRace,
  type BotSummary,
  type NodeSummary,
  type ProjectSummary,
  type ProviderCatalogEntry,
  type ProviderQuotaReading,
  type SessionBroadcastRequestPayload,
  type SessionBroadcastResponse,
  type SessionRaceIsolationMode,
  type SessionRaceTargetPayload,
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

export type RaceModalMode = "same_bot" | "mixed";

export interface RaceForkSourcePrefill {
  sessionId: string;
  atTurn: number;
  title?: string | null;
  botId: string;
  projectId?: string | null;
  workstreamId?: string | null;
  hasGitWorkspace?: boolean;
  provider: string;
  model: string;
  effort?: string;
}

export interface OpenBroadcastModalOptions {
  mode?: RaceModalMode;
  forkSource?: RaceForkSourcePrefill;
  projectId?: string | null;
  workstreamId?: string | null;
}

export function dispatchOpenBroadcastModal(opts?: OpenBroadcastModalOptions): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<OpenBroadcastModalOptions | undefined>(OPEN_BROADCAST_MODAL_EVENT, { detail: opts }));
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
  allowEmptyPrompt?: boolean;
}): boolean {
  if (params.submitting) return false;
  const countOk =
    params.selectedBotIds.length >= BROADCAST_MIN_BOTS &&
    params.selectedBotIds.length <= BROADCAST_MAX_BOTS;
  if (!countOk) return false;
  if (params.allowEmptyPrompt) return true;
  return params.prompt.trim().length > 0;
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
      const extraLabel = extra.map((item) => item.label ?? item.botName).join("、");
      const third = extra[0]!;
      notifySuccess(`已启动 ${res.created.length} 路并发竞赛`, {
        description: `其余 ${extra.length} 条赛道已创建：${extraLabel}`,
        action: {
          label: `打开 ${third.label ?? third.botName}`,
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
      notifySuccess(
        `已开启双栏分屏对比：${first.label ?? first.botName} vs ${second.label ?? second.botName}`,
      );
    } else {
      notifySuccess(`已向 ${res.created.length} 条赛道并发派发任务`);
    }
  }

  if (res.errors.length > 0) {
    const summary = res.errors
      .map((err) => `${err.botName ?? err.botId}: ${err.error}`)
      .join("；");
    notifyWarning(`有 ${res.errors.length} 条赛道派发失败`, {
      description: summary,
    });
  }

  return res;
}

interface LaneDraft {
  key: string;
  botId: string;
  provider: string;
  model: string;
  effort: "low" | "medium" | "high" | "xhigh";
}

const EFFORT_OPTIONS: Array<"low" | "medium" | "high" | "xhigh"> = [
  "low",
  "medium",
  "high",
  "xhigh",
];

function normalizeEffort(raw?: string): "low" | "medium" | "high" | "xhigh" {
  if (raw === "low" || raw === "medium" || raw === "high" || raw === "xhigh") return raw;
  return "medium";
}

function summarizeProviderQuotaHint(
  readings: readonly ProviderQuotaReading[],
  nodeId: string,
  providerId: string,
): string | null {
  const norm = providerId.toLowerCase();
  const match = readings.find((r) => {
    if (r.nodeId !== nodeId) return false;
    const rp = r.provider.toLowerCase();
    return rp === norm || norm.includes(rp) || rp.includes(norm);
  });
  if (!match || match.status === "unavailable") return null;
  const primaryWin = match.windows[0];
  if (primaryWin && typeof primaryWin.remainingPercent === "number") {
    return `${Math.round(primaryWin.remainingPercent)}% 剩余`;
  }
  const bucket = match.buckets[0];
  if (bucket && typeof bucket.remainingPercent === "number") {
    return `${Math.round(bucket.remainingPercent)}% 剩余`;
  }
  if (match.planType) return match.planType;
  return null;
}

export interface MultiBotBroadcastModalProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  hubUrl: string;
  bots: BotSummary[];
  nodes: NodeSummary[];
  projects?: ProjectSummary[];
  workstreams: WorkstreamSummary[];
  initialOptions?: OpenBroadcastModalOptions | null;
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
  projects = [],
  workstreams,
  initialOptions,
  onNavigateGuarded,
  onRefreshSessions,
  onRefreshWorkstreams,
}: MultiBotBroadcastModalProps) {
  const nodeById = useMemo(() => new Map(nodes.map((n) => [n.id, n])), [nodes]);
  const botById = useMemo(() => new Map(bots.map((b) => [b.id, b])), [bots]);
  const activeWorkstreams = useMemo(
    () => workstreams.filter((w) => w.status === "active"),
    [workstreams],
  );
  const onlineBotIds = useMemo(
    () => selectTopOnlineBotIds(bots, nodeById, BROADCAST_MAX_BOTS),
    [bots, nodeById],
  );

  const [mode, setMode] = useState<RaceModalMode>("same_bot");
  const [sameBotId, setSameBotId] = useState<string>("");
  const [lanes, setLanes] = useState<LaneDraft[]>([]);
  const [forkSource, setForkSource] = useState<RaceForkSourcePrefill | null>(null);
  const [title, setTitle] = useState("");
  const [workstreamId, setWorkstreamId] = useState("");
  const [projectId, setProjectId] = useState("");
  const [isolationMode, setIsolationMode] = useState<SessionRaceIsolationMode>("auto_isolated");
  const [blindMode, setBlindMode] = useState(false);
  const [prompt, setPrompt] = useState("");
  const [autoSplit, setAutoSplit] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [catalog, setCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [quotaReadings, setQuotaReadings] = useState<ProviderQuotaReading[]>([]);

  const idempotencyKeyRef = useRef<string>("");
  const titleIme = useImeCompositionGuard();
  const promptIme = useImeCompositionGuard();
  const modKeyLabel = isMacOS() ? "⌘" : "Ctrl";

  // Fetch provider catalog & quota hints when opened
  useEffect(() => {
    if (!open) return;
    const ctrl = new AbortController();
    void fetchProviderCatalog(hubUrl, ctrl.signal)
      .then((entries) => {
        if (!ctrl.signal.aborted) setCatalog(entries);
      })
      .catch(() => undefined);
    void fetchProviderQuota(hubUrl, { signal: ctrl.signal })
      .then((resp) => {
        if (!ctrl.signal.aborted) setQuotaReadings(resp.readings ?? []);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [open, hubUrl]);

  const providersForNode = useMemo(() => {
    return (nodeId: string): ProviderCatalogEntry[] => {
      const node = nodeById.get(nodeId);
      const capProviders = node?.capabilities?.acpProviders ?? [];
      if (catalog.length === 0) return [];
      if (capProviders.length === 0) return catalog;
      const filtered = catalog.filter(
        (entry) =>
          entry.availableOnNodes.includes(nodeId) ||
          capProviders.includes(entry.id) ||
          capProviders.some((c) => c.toLowerCase() === entry.id.toLowerCase()),
      );
      return filtered.length > 0 ? filtered : catalog;
    };
  }, [catalog, nodeById]);

  const makeLaneDraft = (
    bot: BotSummary,
    override?: { provider?: string; model?: string; effort?: string },
  ): LaneDraft => ({
    key: `lane_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
    botId: bot.id,
    provider: override?.provider || bot.defaultProvider,
    model: override?.model || bot.defaultModel,
    effort: normalizeEffort(override?.effort || bot.defaultEffort),
  });

  // Reset form state cleanly on open/close
  useEffect(() => {
    if (!open) {
      setLanes([]);
      setForkSource(null);
      setTitle("");
      setWorkstreamId("");
      setProjectId("");
      setIsolationMode("auto_isolated");
      setBlindMode(false);
      setPrompt("");
      setAutoSplit(true);
      setSubmitting(false);
      idempotencyKeyRef.current = "";
      return;
    }
    idempotencyKeyRef.current = `web_race_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;

    const src = initialOptions?.forkSource ?? null;
    setForkSource(src);

    if (src) {
      const srcBot = botById.get(src.botId) ?? bots[0];
      setMode("same_bot");
      setSameBotId(srcBot?.id ?? src.botId);
      setProjectId(src.projectId ?? "");
      setWorkstreamId(src.workstreamId ?? "");
      setIsolationMode("auto_isolated");
      setTitle(src.title ? `${src.title} (Fork @ T${src.atTurn})` : "");
      if (srcBot) {
        setLanes([
          makeLaneDraft(srcBot, {
            provider: src.provider,
            model: src.model,
            effort: src.effort,
          }),
          makeLaneDraft(srcBot, {
            provider: src.provider,
            model: src.model,
            effort: src.effort === "high" ? "medium" : "high",
          }),
        ]);
      }
      return;
    }

    const defaultMode: RaceModalMode =
      initialOptions?.mode ?? (bots.length < 2 ? "same_bot" : "same_bot");
    setMode(defaultMode);
    setProjectId(initialOptions?.projectId ?? "");
    setWorkstreamId(initialOptions?.workstreamId ?? "");

    const firstOnlineBot =
      bots.find((b) => nodeById.get(b.defaultNodeId)?.status === "online") ?? bots[0];
    if (firstOnlineBot) {
      setSameBotId(firstOnlineBot.id);
      if (defaultMode === "same_bot") {
        setLanes([
          makeLaneDraft(firstOnlineBot),
          makeLaneDraft(firstOnlineBot, {
            effort: firstOnlineBot.defaultEffort === "high" ? "medium" : "high",
          }),
        ]);
      } else {
        const preIds = selectTopOnlineBotIds(bots, nodeById, 2);
        const seedIds =
          preIds.length >= 2 ? preIds : bots.slice(0, 2).map((b) => b.id);
        setLanes(
          seedIds
            .map((id) => botById.get(id))
            .filter((b): b is BotSummary => Boolean(b))
            .map((b) => makeLaneDraft(b)),
        );
      }
    }
  }, [open, bots, botById, nodeById, initialOptions]);

  const effectiveBotIds = useMemo(() => lanes.map((l) => l.botId), [lanes]);
  const hasGitIsolationContext = Boolean(projectId || forkSource?.hasGitWorkspace);

  const canSubmit = canSubmitBroadcast({
    selectedBotIds: effectiveBotIds,
    prompt,
    submitting,
    allowEmptyPrompt: Boolean(forkSource),
  });

  function switchMode(nextMode: RaceModalMode) {
    if (nextMode === mode) return;
    setMode(nextMode);
    if (nextMode === "same_bot") {
      const baseBot = botById.get(sameBotId) ?? bots[0];
      if (baseBot) {
        setSameBotId(baseBot.id);
        setLanes((prev) => {
          const base = prev.length >= 2 ? prev.slice(0, BROADCAST_MAX_BOTS) : [makeLaneDraft(baseBot), makeLaneDraft(baseBot)];
          return base.map((l) => ({ ...l, botId: baseBot.id }));
        });
      }
    } else {
      const preIds = selectTopOnlineBotIds(bots, nodeById, 2);
      const seedIds = preIds.length >= 2 ? preIds : bots.slice(0, Math.min(2, bots.length)).map((b) => b.id);
      if (seedIds.length >= 2) {
        setLanes(
          seedIds
            .map((id) => botById.get(id))
            .filter((b): b is BotSummary => Boolean(b))
            .map((b) => makeLaneDraft(b)),
        );
      }
    }
  }

  function applyBestOfN(count: 2 | 3) {
    const baseBot = botById.get(sameBotId) ?? bots[0];
    if (!baseBot) return;
    const template = lanes[0] ?? makeLaneDraft(baseBot);
    const next: LaneDraft[] = [];
    for (let i = 0; i < count; i++) {
      next.push(
        makeLaneDraft(baseBot, {
          provider: template.provider,
          model: template.model,
          effort: template.effort,
        }),
      );
    }
    setLanes(next);
  }

  function addLane() {
    if (lanes.length >= BROADCAST_MAX_BOTS) return;
    const baseBot =
      mode === "same_bot"
        ? (botById.get(sameBotId) ?? bots[0])
        : (bots.find((b) => !lanes.some((l) => l.botId === b.id)) ?? bots[0]);
    if (!baseBot) return;
    const availableProviders = providersForNode(baseBot.defaultNodeId);
    const usedProviders = new Set(lanes.map((l) => l.provider));
    const nextProv = availableProviders.find((p) => !usedProviders.has(p.id));
    setLanes((prev) => [
      ...prev,
      makeLaneDraft(
        baseBot,
        nextProv ? { provider: nextProv.id, model: nextProv.defaultModel } : undefined,
      ),
    ]);
  }

  function removeLane(key: string) {
    if (lanes.length <= BROADCAST_MIN_BOTS) return;
    setLanes((prev) => prev.filter((l) => l.key !== key));
  }

  function updateLane(key: string, patch: Partial<Omit<LaneDraft, "key">>) {
    setLanes((prev) =>
      prev.map((lane) => {
        if (lane.key !== key) return lane;
        const next = { ...lane, ...patch };
        if (patch.botId && patch.botId !== lane.botId) {
          const nextBot = botById.get(patch.botId);
          if (nextBot) {
            next.provider = nextBot.defaultProvider;
            next.model = nextBot.defaultModel;
            next.effort = normalizeEffort(nextBot.defaultEffort);
          }
        }
        if (patch.provider && patch.provider !== lane.provider) {
          const entry = catalog.find((c) => c.id === patch.provider);
          if (entry && entry.defaultModel) {
            next.model = entry.defaultModel;
          }
        }
        return next;
      }),
    );
  }

  async function submitBroadcast(): Promise<void> {
    if (!canSubmit) return;
    if (titleIme.isRecentlyComposing() || promptIme.isRecentlyComposing()) {
      return;
    }
    setSubmitting(true);
    try {
      const targets: SessionRaceTargetPayload[] = lanes.map((l) => ({
        botId: mode === "same_bot" && sameBotId ? sameBotId : l.botId,
        provider: l.provider,
        model: l.model,
        effort: l.effort,
      }));

      let res: SessionBroadcastResponse;
      if (forkSource) {
        res = await executeBroadcastSubmission({
          hubUrl,
          payload: {
            targets,
            prompt: prompt.trim(),
            ...(title.trim() ? { title: title.trim() } : {}),
            ...(workstreamId ? { workstreamId } : {}),
            ...(projectId ? { projectId } : {}),
            isolationMode,
            blindMode,
          },
          autoSplit,
          broadcastFn: async () =>
            forkSessionToRace(hubUrl, forkSource.sessionId, {
              atTurn: forkSource.atTurn,
              targets,
              ...(prompt.trim() ? { prompt: prompt.trim() } : {}),
              ...(title.trim() ? { title: title.trim() } : {}),
              isolationMode,
              blindMode,
            }),
          refreshSessions: onRefreshSessions,
          refreshWorkstreams: onRefreshWorkstreams,
          navigateToSession: (sessionId) =>
            onNavigateGuarded({ kind: "session", sessionId }, { highlightTurnIndex: null }),
        });
      } else {
        const payload: SessionBroadcastRequestPayload = {
          targets,
          prompt: prompt.trim(),
          ...(title.trim() ? { title: title.trim() } : {}),
          ...(workstreamId ? { workstreamId } : {}),
          ...(projectId ? { projectId } : {}),
          ...(hasGitIsolationContext || isolationMode === "shared_readonly"
            ? { isolationMode }
            : {}),
          ...(blindMode ? { blindMode: true } : {}),
        };
        res = await executeBroadcastSubmission({
          hubUrl,
          payload,
          autoSplit,
          idempotencyKey: idempotencyKeyRef.current || undefined,
          refreshSessions: onRefreshSessions,
          refreshWorkstreams: onRefreshWorkstreams,
          navigateToSession: (sessionId) =>
            onNavigateGuarded({ kind: "session", sessionId }, { highlightTurnIndex: null }),
        });
      }

      if (res.created.length > 0) {
        onOpenChange(false);
      } else {
        idempotencyKeyRef.current = `web_race_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      }
    } catch (err) {
      idempotencyKeyRef.current = `web_race_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
      toast.error(err instanceof Error ? err.message : "启动多路竞赛失败");
    } finally {
      setSubmitting(false);
    }
  }

  function handleFormSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    void submitBroadcast();
  }

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay className="radix-overlay" />
        <Dialog.Content
          className="radix-content"
          data-testid="multi-bot-broadcast-modal"
          style={{ width: "min(720px, calc(100vw - 24px))", maxHeight: "90vh", overflowY: "auto" }}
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
                {forkSource ? (
                  <GitFork size={16} color="var(--accent-primary)" />
                ) : (
                  <Columns2 size={16} color="var(--accent-primary)" />
                )}
                <span>
                  {forkSource
                    ? `从 Turn #${forkSource.atTurn} 分叉竞赛 (Fork-to-Race)`
                    : "多路并发竞赛 / A-B 对比 (Race Arena)"}
                </span>
              </Dialog.Title>
              <Dialog.Description
                style={{
                  margin: "4px 0 0",
                  fontSize: 12,
                  color: "var(--text-muted)",
                }}
              >
                支持单 Bot 跨 CLI/模型/思考强度并发竞赛（含 Best-of-N），或多 Bot 混合编排；绑定项目时默认自动分配独立 CoW Worktree 隔离。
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
            {/* Mode Switcher Tabs */}
            {!forkSource && (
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
                    display: "inline-flex",
                    padding: 3,
                    borderRadius: "var(--radius-md)",
                    background: "var(--bg-subtle)",
                    border: "1px solid var(--border-hairline)",
                    gap: 4,
                  }}
                >
                  <button
                    type="button"
                    data-testid="race-mode-same-bot"
                    className={`ui-btn ui-btn-xs ${mode === "same_bot" ? "ui-btn-primary" : "ui-btn-ghost"}`}
                    onClick={() => switchMode("same_bot")}
                  >
                    单 Bot 跨模型/CLI 竞赛
                  </button>
                  <button
                    type="button"
                    data-testid="race-mode-mixed"
                    className={`ui-btn ui-btn-xs ${mode === "mixed" ? "ui-btn-primary" : "ui-btn-ghost"}`}
                    onClick={() => switchMode("mixed")}
                  >
                    多 Bot 混合阵容
                  </button>
                </div>

                <span
                  className="mono"
                  data-testid="broadcast-selected-count"
                  style={{
                    fontSize: 12,
                    fontWeight: 500,
                    color:
                      lanes.length < BROADCAST_MIN_BOTS
                        ? "var(--status-warn)"
                        : "var(--text-muted)",
                  }}
                >
                  ({lanes.length}/{BROADCAST_MAX_BOTS} 条赛道)
                </span>
              </div>
            )}

            {/* Same-Bot Selector & Best-of-N Quick Buttons */}
            {mode === "same_bot" && (
              <div
                style={{
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  flexWrap: "wrap",
                  padding: "8px 10px",
                  borderRadius: "var(--radius-md)",
                  background: "var(--bg-subtle)",
                  border: "1px solid var(--border-hairline)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 8, flex: 1, minWidth: 200 }}>
                  <label
                    htmlFor="race-same-bot-select"
                    style={{ fontSize: 12, fontWeight: 600, whiteSpace: "nowrap" }}
                  >
                    参赛 Bot
                  </label>
                  <select
                    id="race-same-bot-select"
                    data-testid="race-same-bot-select"
                    className="ui-select"
                    value={sameBotId}
                    disabled={Boolean(forkSource)}
                    onChange={(e) => {
                      const nextId = e.target.value;
                      setSameBotId(nextId);
                      const nextBot = botById.get(nextId);
                      if (nextBot) {
                        setLanes((prev) =>
                          prev.map((l) => ({
                            ...l,
                            botId: nextBot.id,
                          })),
                        );
                      }
                    }}
                    style={{ flex: 1 }}
                  >
                    {bots.map((b) => {
                      const online = nodeById.get(b.defaultNodeId)?.status === "online";
                      return (
                        <option key={b.id} value={b.id}>
                          {b.name} ({online ? "在线" : "离线"})
                        </option>
                      );
                    })}
                  </select>
                </div>

                <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="race-preset-2x"
                    onClick={() => applyBestOfN(2)}
                    title="使用首条赛道配置生成 2 路同配置 Best-of-2"
                  >
                    2x Best-of-2
                  </button>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="race-preset-3x"
                    onClick={() => applyBestOfN(3)}
                    title="使用首条赛道配置生成 3 路同配置 Best-of-3"
                  >
                    3x Best-of-3
                  </button>
                </div>
              </div>
            )}

            {/* Mixed Mode Quick Presets */}
            {mode === "mixed" && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <button
                  type="button"
                  className="ui-btn ui-btn-ghost ui-btn-xs"
                  data-testid="broadcast-preset-top2-online"
                  disabled={onlineBotIds.length === 0}
                  onClick={() => {
                    const ids = selectTopOnlineBotIds(bots, nodeById, 2);
                    setLanes(
                      ids
                        .map((id) => botById.get(id))
                        .filter((b): b is BotSummary => Boolean(b))
                        .map((b) => makeLaneDraft(b)),
                    );
                  }}
                >
                  <Sparkles size={11} />
                  <span>选前 2 个在线 Bot</span>
                </button>
                {onlineBotIds.length > 2 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="broadcast-preset-all-online"
                    onClick={() => {
                      setLanes(
                        onlineBotIds
                          .map((id) => botById.get(id))
                          .filter((b): b is BotSummary => Boolean(b))
                          .map((b) => makeLaneDraft(b)),
                      );
                    }}
                  >
                    <span>选全部在线 ({onlineBotIds.length})</span>
                  </button>
                )}
                {lanes.length > 0 && (
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="broadcast-clear-selection"
                    onClick={() => setLanes([])}
                  >
                    <span>清空</span>
                  </button>
                )}
              </div>
            )}

            {/* Lanes Configurator */}
            {bots.length === 0 ? (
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
                暂无可用 Bot，请先创建一个 Bot。
              </div>
            ) : (
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                <div
                  data-testid="race-lanes-list"
                  style={{ display: "flex", flexDirection: "column", gap: 6, maxHeight: 230, overflowY: "auto" }}
                >
                  {lanes.map((lane, idx) => {
                    const laneBot = botById.get(mode === "same_bot" ? sameBotId : lane.botId) ?? bots[0];
                    const availProviders = laneBot ? providersForNode(laneBot.defaultNodeId) : catalog;
                    const providerEntry =
                      availProviders.find((p) => p.id === lane.provider) ??
                      catalog.find((p) => p.id === lane.provider);
                    const modelOptions = providerEntry?.models ?? [];
                    const quotaHint = laneBot
                      ? summarizeProviderQuotaHint(quotaReadings, laneBot.defaultNodeId, lane.provider)
                      : null;

                    return (
                      <div
                        key={lane.key}
                        data-testid={`race-lane-row-${idx}`}
                        style={{
                          display: "grid",
                          gridTemplateColumns:
                            mode === "mixed"
                              ? "28px minmax(110px, 1fr) minmax(110px, 1fr) minmax(130px, 1.3fr) 86px 28px"
                              : "28px minmax(120px, 1fr) minmax(160px, 1.4fr) 92px 28px",
                          gap: 6,
                          alignItems: "center",
                          padding: "7px 8px",
                          borderRadius: "var(--radius-md)",
                          border: "1px solid var(--border-hairline)",
                          background: "var(--bg-surface)",
                        }}
                      >
                        <span
                          className="mono"
                          style={{
                            fontSize: 11,
                            fontWeight: 600,
                            color: "var(--accent-primary)",
                            textAlign: "center",
                          }}
                        >
                          #{idx + 1}
                        </span>

                        {mode === "mixed" && (
                          <select
                            className="ui-select"
                            data-testid={`race-lane-bot-${idx}`}
                            value={lane.botId}
                            onChange={(e) => updateLane(lane.key, { botId: e.target.value })}
                          >
                            {bots.map((b) => (
                              <option key={b.id} value={b.id}>
                                {b.name}
                              </option>
                            ))}
                          </select>
                        )}

                        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                          <select
                            className="ui-select"
                            data-testid={`race-lane-provider-${idx}`}
                            value={lane.provider}
                            onChange={(e) => updateLane(lane.key, { provider: e.target.value })}
                          >
                            {!availProviders.some((p) => p.id === lane.provider) && (
                              <option value={lane.provider}>{lane.provider}</option>
                            )}
                            {availProviders.map((p) => (
                              <option key={p.id} value={p.id}>
                                {p.label || p.id}
                              </option>
                            ))}
                          </select>
                          {quotaHint && (
                            <span
                              className="mono"
                              style={{ fontSize: 10, color: "var(--text-faint)", paddingLeft: 2 }}
                            >
                              额度: {quotaHint}
                            </span>
                          )}
                        </div>

                        {modelOptions.length > 0 ? (
                          <select
                            className="ui-select"
                            data-testid={`race-lane-model-${idx}`}
                            value={lane.model}
                            onChange={(e) => updateLane(lane.key, { model: e.target.value })}
                          >
                            {!modelOptions.some((m) => m.id === lane.model) && (
                              <option value={lane.model}>{lane.model}</option>
                            )}
                            {modelOptions.map((m) => (
                              <option key={m.id} value={m.id}>
                                {m.label || m.id}
                              </option>
                            ))}
                          </select>
                        ) : (
                          <input
                            className="ui-input"
                            data-testid={`race-lane-model-${idx}`}
                            value={lane.model}
                            onChange={(e) => updateLane(lane.key, { model: e.target.value })}
                            placeholder="模型 ID"
                          />
                        )}

                        <select
                          className="ui-select"
                          data-testid={`race-lane-effort-${idx}`}
                          value={lane.effort}
                          onChange={(e) =>
                            updateLane(lane.key, { effort: normalizeEffort(e.target.value) })
                          }
                        >
                          {EFFORT_OPTIONS.map((eff) => (
                            <option key={eff} value={eff}>
                              {eff}
                            </option>
                          ))}
                        </select>

                        <button
                          type="button"
                          className="ui-btn ui-btn-ghost ui-btn-xs"
                          data-testid={`race-lane-remove-${idx}`}
                          disabled={lanes.length <= BROADCAST_MIN_BOTS}
                          onClick={() => removeLane(lane.key)}
                          title="移除赛道"
                          aria-label="移除赛道"
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    );
                  })}
                </div>

                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between" }}>
                  <button
                    type="button"
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    data-testid="race-add-lane-btn"
                    disabled={lanes.length >= BROADCAST_MAX_BOTS}
                    onClick={addLane}
                  >
                    <Plus size={12} />
                    <span>添加变体赛道 ({lanes.length}/{BROADCAST_MAX_BOTS})</span>
                  </button>
                  <span style={{ fontSize: 11, color: "var(--text-faint)" }}>
                    允许同一 Bot 重复参赛，自动按 CLI / 模型区分命名
                  </span>
                </div>
              </div>
            )}

            {/* Project + Isolation Mode */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label
                  htmlFor="race-project-select"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 12,
                    fontWeight: 600,
                    marginBottom: 4,
                  }}
                >
                  <FolderGit2 size={12} color="var(--text-muted)" />
                  <span>绑定代码项目（可选）</span>
                </label>
                <select
                  id="race-project-select"
                  data-testid="race-project-select"
                  className="ui-select"
                  value={projectId}
                  disabled={Boolean(forkSource)}
                  onChange={(e) => {
                    setProjectId(e.target.value);
                    if (e.target.value) setIsolationMode("auto_isolated");
                  }}
                >
                  <option value="">不绑定项目（纯对话）</option>
                  {projects.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.defaultBranch})
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label
                  htmlFor="race-isolation-select"
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 5,
                    fontSize: 12,
                    fontWeight: 600,
                    marginBottom: 4,
                  }}
                >
                  <ShieldCheck size={12} color="var(--status-ok)" />
                  <span>并发工作区隔离</span>
                </label>
                <select
                  id="race-isolation-select"
                  data-testid="race-isolation-select"
                  className="ui-select"
                  value={isolationMode}
                  onChange={(e) =>
                    setIsolationMode(e.target.value as SessionRaceIsolationMode)
                  }
                >
                  <option value="auto_isolated">Auto Isolated (CoW Worktree · 默认推荐)</option>
                  <option value="cow_clone">CoW Clone Worktree</option>
                  <option value="new_worktree">标准 Git Worktree</option>
                  <option value="shared_readonly">Shared Read-Only (强制 L0 只读)</option>
                </select>
              </div>
            </div>

            {hasGitIsolationContext && (
              <div
                data-testid="race-isolation-banner"
                style={{
                  fontSize: 11.5,
                  padding: "6px 10px",
                  borderRadius: "var(--radius-sm)",
                  background:
                    isolationMode === "shared_readonly"
                      ? "color-mix(in srgb, var(--status-warn) 10%, var(--bg-subtle))"
                      : "color-mix(in srgb, var(--status-ok) 10%, var(--bg-subtle))",
                  border: "1px solid var(--border-hairline)",
                  color: "var(--text-secondary)",
                }}
              >
                {isolationMode === "shared_readonly"
                  ? "已选择共享只读模式：所有赛道将强制锁定为 L0 只读权限，严禁写入本地代码仓库。"
                  : "已启用强制独立 Worktree 隔离：每条赛道自动创建独立分支与工作目录，零并行写冲突。"}
              </div>
            )}

            {/* Optional title + optional Workstream binding */}
            <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 10 }}>
              <div>
                <label
                  htmlFor="broadcast-title-input"
                  style={{ display: "block", fontSize: 12, fontWeight: 600, marginBottom: 4 }}
                >
                  竞赛标题（可选）
                </label>
                <input
                  id="broadcast-title-input"
                  data-testid="broadcast-title-input"
                  className="ui-input"
                  placeholder="例如：缓存层方案 A/B 对比"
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
                <span>{forkSource ? "分叉后首条竞赛提示词（可选）" : "并发提示词"}</span>
                <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-faint)" }}>
                  {modKeyLabel}+Enter 发送
                </span>
              </label>
              <textarea
                id="broadcast-prompt-input"
                data-testid="broadcast-prompt-input"
                className="ui-textarea"
                rows={4}
                placeholder={
                  forkSource
                    ? "输入要发给各分叉赛道的新探索指令（留空则仅创建隔离分叉）..."
                    : "输入要同时发给所有赛道的问题或任务描述..."
                }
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
                style={{ width: "100%", resize: "vertical", minHeight: 88 }}
              />
            </div>

            {/* Auto Split-View + Blind Mode Toggles */}
            <div style={{ display: "flex", alignItems: "center", gap: 18, flexWrap: "wrap" }}>
              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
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
                <span>启动后自动双栏分屏对比（前 2 条赛道）</span>
              </label>

              <label
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 7,
                  fontSize: 12.5,
                  color: "var(--text-primary)",
                  cursor: "pointer",
                  userSelect: "none",
                }}
              >
                <input
                  type="checkbox"
                  data-testid="race-blind-mode-toggle"
                  checked={blindMode}
                  onChange={(e) => setBlindMode(e.target.checked)}
                />
                <EyeOff size={13} color="var(--text-muted)" />
                <span>盲测模式（揭晓前隐藏模型身份为 Candidate A/B/C…）</span>
              </label>
            </div>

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
                    ? "正在启动竞赛..."
                    : forkSource
                      ? `分叉并启动 (${lanes.length} 路)`
                      : `启动并发竞赛 (${lanes.length} 路)`}
                </span>
              </button>
            </div>
          </form>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
