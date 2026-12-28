import {
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  ArrowDownLeft,
  BookmarkPlus,
  ChevronDown,
  ChevronUp,
  Clock,
  Cpu,
  History,
  Loader2,
  Lock,
  MessagesSquare,
  Plus,
  Quote,
  Send,
  Sparkles,
  Square,
  Trash2,
  Unlock,
  Wrench,
  X,
} from "lucide-react";
import "../../styles/sidechat-v2.css";
import {
  createSidechat,
  deleteSidechat,
  fetchSidechats,
  hubFetch,
  updateSidechat,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type ProviderCatalogEntry,
  type SessionSummary,
  type SidechatSummary,
} from "../../lib/api.js";
import { buildConversationTimeline, type ConversationTurn } from "../../lib/chat-stream.js";
import { shouldTriggerComposerSend, useImeCompositionGuard } from "../../lib/ime.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { useSessionLiveStream } from "../../lib/live-stream-store.js";
import { isSessionTurnActive } from "../../lib/rollback-ux.js";
import { dispatchInsertComposerRef } from "../conversation/ConversationComposer.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  buildQuickCapturePrefillFromChatMessage,
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import {
  buildSidechatStarterChips,
  consumePendingOpenSidechatEvents,
  deriveSidechatDisplayTitle,
  dispatchSidechatStatusSummary,
  formatCitationsForPrompt,
  formatRelativeCompactTime,
  formatSidechatBringBackText,
  markOpenSidechatConsumed,
  OPEN_SIDECHAT_EVENT,
  SIDECHAT_WS_EVENT,
  splitStoredUserCitations,
  type OpenSidechatEventDetail,
  type SidechatCitation,
  type SidechatWsEventDetail,
} from "./sidechat-helpers.js";

const EFFORT_OPTIONS: ReadonlyArray<{ id: "low" | "medium" | "high" | "xhigh"; label: string }> = [
  { id: "low", label: "低" },
  { id: "medium", label: "中" },
  { id: "high", label: "高" },
  { id: "xhigh", label: "极高" },
];

export interface InspectorSidechatPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  bots: BotSummary[];
  linkContext?: ActiveLinkContext;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  onRefresh?: () => void;
}

const DRAFT_TAB_ID = "__draft__";

function SidechatTurnItem({
  turn,
  theme,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: {
  turn: ConversationTurn;
  theme: "light" | "dark";
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
}) {
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const rawUserText = turn.userEvent?.text ?? "";
  const parsedUser = useMemo(() => splitStoredUserCitations(rawUserText), [rawUserText]);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      {rawUserText && (
        <div className="sidechat-msg-user-wrap">
          {parsedUser.citations.length > 0 && (
            <div className="sidechat-msg-user-cites">
              {parsedUser.citations.map((cite, idx) => (
                <div key={idx} className="sidechat-msg-user-cite-item" title={cite}>
                  {cite}
                </div>
              ))}
            </div>
          )}
          {parsedUser.question && (
            <div className="sidechat-msg-user-bubble">{parsedUser.question}</div>
          )}
        </div>
      )}

      {(turn.tools.length > 0 || turn.assistantFinal || turn.error || turn.thinkingText) && (
        <div className="sidechat-msg-assistant">
          {turn.tools.length > 0 && (
            <div>
              <button
                type="button"
                className="sidechat-tool-pill"
                onClick={() => setToolsExpanded((v) => !v)}
              >
                <Wrench size={11} />
                <span>
                  {turn.tools.length} 次只读检查
                  {turn.tools.some((t) => t.status === "running") ? " (进行中)" : ""}
                </span>
                {toolsExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
              {toolsExpanded && (
                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 5 }}>
                  {turn.tools.map((tool) => (
                    <div key={tool.callId} className="sidechat-tool-pill" style={{ whiteSpace: "normal" }}>
                      <span className="mono" style={{ fontWeight: 600 }}>
                        {tool.label}
                      </span>
                      {tool.detail && (
                        <span style={{ color: "var(--text-muted)", marginLeft: 4 }}>
                          {tool.detail.slice(0, 140)}
                        </span>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {turn.assistantFinal?.finalText && (
            <MarkdownRenderer
              content={turn.assistantFinal.finalText}
              eventId={`sidechat_turn_${turn.turnIndex}`}
              theme={theme}
              onFileClick={onOpenFile}
              onWebPreviewClick={onOpenWebPreview}
              linkContext={linkContext}
            />
          )}

          {turn.error && (
            <div className="sidechat-error-box">
              {turn.error.message || turn.error.code || "旁聊执行失败"}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function InspectorSidechatPaneInner({
  active,
  hubUrl,
  theme,
  session,
  bot,
  node,
  bots,
  linkContext,
  onOpenFile,
  onOpenWebPreview,
  onRefresh,
}: InspectorSidechatPaneProps) {
  const parentSessionId = session?.id ?? null;
  const parentIsReadOnly = useMemo(() => {
    if (!session) return true;
    if (bot?.permissionPolicy === "L0") return true;
    if (
      typeof session.source === "string" &&
      /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(session.source)
    ) {
      return true;
    }
    return false;
  }, [bot?.permissionPolicy, session]);

  const [sidechats, setSidechats] = useState<SidechatSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [activeTabId, setActiveTabId] = useState<string>(DRAFT_TAB_ID);
  const [showDraftTab, setShowDraftTab] = useState(true);
  const [unreadIds, setUnreadIds] = useState<Set<string>>(() => new Set());
  const [eventsBySidechat, setEventsBySidechat] = useState<Record<string, DurableEventRecord[]>>({});
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [optimisticUserText, setOptimisticUserText] = useState<{
    sidechatId: string;
    text: string;
  } | null>(null);

  // Composer & lazy draft settings
  const [inputText, setInputText] = useState("");
  const [citations, setCitations] = useState<SidechatCitation[]>([]);
  const [citesExpanded, setCitesExpanded] = useState(false);
  const [citesHovered, setCitesHovered] = useState(false);
  const [draftCanRun, setDraftCanRun] = useState(false);
  const [draftProvider, setDraftProvider] = useState<string>(session?.provider ?? bot?.defaultProvider ?? "");
  const [draftModel, setDraftModel] = useState<string>(session?.model ?? bot?.defaultModel ?? "");
  const [draftEffort, setDraftEffort] = useState<string>(session?.effort ?? bot?.defaultEffort ?? "medium");
  const [sending, setSending] = useState(false);
  const [togglingCanRun, setTogglingCanRun] = useState(false);

  // Popovers & Modals
  const [historyOpen, setHistoryOpen] = useState(false);
  const [modelPopoverOpen, setModelPopoverOpen] = useState(false);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);
  const [captureModalOpen, setCaptureModalOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const imeGuard = useImeCompositionGuard();
  const prevStatusMapRef = useRef<Map<string, string>>(new Map());
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;

  const openSidechats = useMemo(() => sidechats.filter((s) => !s.closed), [sidechats]);
  const closedSidechats = useMemo(() => sidechats.filter((s) => s.closed), [sidechats]);

  const activeSidechat = useMemo(
    () => (activeTabId !== DRAFT_TAB_ID ? sidechats.find((s) => s.id === activeTabId) ?? null : null),
    [activeTabId, sidechats],
  );

  // Isolated per-sidechat live streaming subscription (ZERO cross-talk with main session!)
  const liveSnapshot = useSessionLiveStream(activeSidechat?.id ?? null);
  const parentLiveSnapshot = useSessionLiveStream(parentSessionId);
  const isParentStreaming = Boolean(
    session &&
      (isSessionTurnActive(session.status) ||
        parentLiveSnapshot.liveText.length > 0 ||
        parentLiveSnapshot.liveThinking.length > 0),
  );

  // Sync draft defaults when parent session switches
  useEffect(() => {
    setDraftProvider(session?.provider ?? bot?.defaultProvider ?? "");
    setDraftModel(session?.model ?? bot?.defaultModel ?? "");
    setDraftEffort(session?.effort ?? bot?.defaultEffort ?? "medium");
    setDraftCanRun(false);
    setCitations([]);
    setCitesExpanded(false);
    setOptimisticUserText(null);
    setActiveTabId(DRAFT_TAB_ID);
    setShowDraftTab(true);
    setUnreadIds(new Set());
  }, [parentSessionId, session?.provider, session?.model, session?.effort, bot?.defaultProvider, bot?.defaultModel, bot?.defaultEffort]);

  // Fetch provider catalog once when active
  useEffect(() => {
    if (!active || !hubUrl || providerCatalog.length > 0) return;
    let cancelled = false;
    void hubFetch<{ providers?: ProviderCatalogEntry[] }>(hubUrl, "/api/v1/providers/models")
      .then((res) => {
        if (!cancelled && Array.isArray(res.providers)) {
          setProviderCatalog(res.providers);
        }
      })
      .catch(() => {
        // Fallback to parent's model
      });
    return () => {
      cancelled = true;
    };
  }, [active, hubUrl, providerCatalog.length]);

  const loadSidechats = useCallback(
    async (opts?: { selectLatestOpen?: boolean }) => {
      if (!hubUrl || !parentSessionId) {
        setSidechats([]);
        return;
      }
      setLoadingList(true);
      try {
        const list = await fetchSidechats(hubUrl, parentSessionId);
        // Track unread completions on inactive tabs
        const prevStatuses = prevStatusMapRef.current;
        const newlyFinished: string[] = [];
        for (const item of list) {
          const prev = prevStatuses.get(item.id);
          if (
            prev &&
            isSessionTurnActive(prev) &&
            !isSessionTurnActive(item.status) &&
            item.id !== activeTabIdRef.current
          ) {
            newlyFinished.push(item.id);
          }
          prevStatuses.set(item.id, item.status);
        }
        if (newlyFinished.length > 0) {
          setUnreadIds((prev) => {
            const next = new Set(prev);
            for (const id of newlyFinished) next.add(id);
            return next;
          });
        }
        setSidechats(list);
        const openOnes = list.filter((s) => !s.closed);
        const streamingCount = openOnes.filter((s) => isSessionTurnActive(s.status)).length;
        dispatchSidechatStatusSummary({
          parentSessionId,
          openCount: openOnes.length,
          streamingCount,
        });
        if (opts?.selectLatestOpen) {
          if (openOnes.length > 0) {
            setActiveTabId(openOnes[0]!.id);
            setShowDraftTab(false);
          } else {
            setActiveTabId(DRAFT_TAB_ID);
            setShowDraftTab(true);
          }
        }
      } catch {
        // keep current UI state on transient errors
      } finally {
        setLoadingList(false);
      }
    },
    [hubUrl, parentSessionId],
  );

  // Load sidechats whenever parent session changes or tab becomes active
  useEffect(() => {
    if (!parentSessionId) {
      setSidechats([]);
      return;
    }
    void loadSidechats({ selectLatestOpen: true });
  }, [parentSessionId, loadSidechats]);

  const loadEventsForSidechat = useCallback(
    async (sidechatId: string) => {
      if (!hubUrl || !sidechatId || sidechatId === DRAFT_TAB_ID) return;
      setLoadingEvents(true);
      try {
        const res = await hubFetch<{ events?: DurableEventRecord[]; session?: SidechatSummary }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(sidechatId)}/events?tail=120`,
        );
        if (Array.isArray(res.events)) {
          setEventsBySidechat((prev) => ({ ...prev, [sidechatId]: res.events! }));
          setOptimisticUserText((prev) => (prev?.sidechatId === sidechatId ? null : prev));
        }
        if (res.session?.status) {
          const nextStatus = res.session.status;
          setSidechats((prev) =>
            prev.map((s) => (s.id === sidechatId ? { ...s, status: nextStatus } : s)),
          );
        }
      } catch {
        // ignore transient error
      } finally {
        setLoadingEvents(false);
      }
    },
    [hubUrl],
  );

  useEffect(() => {
    if (activeSidechat?.id) {
      void loadEventsForSidechat(activeSidechat.id);
      setUnreadIds((prev) => {
        if (!prev.has(activeSidechat.id)) return prev;
        const next = new Set(prev);
        next.delete(activeSidechat.id);
        return next;
      });
    }
  }, [activeSidechat?.id, loadEventsForSidechat]);

  // Listen to WebSocket events for sidechat status & turn completion
  useEffect(() => {
    if (!parentSessionId) return;
    const onWsEvent = (ev: Event) => {
      const detail = (ev as CustomEvent<SidechatWsEventDetail>).detail;
      if (!detail) return;
      if (detail.kind === "sidechat_updated") {
        if (!detail.parentSessionId || detail.parentSessionId === parentSessionId) {
          void loadSidechats();
        }
        return;
      }
      const isKnownSidechat =
        Boolean(detail.sessionId) &&
        (detail.sessionId === activeTabIdRef.current ||
          sidechats.some((s) => s.id === detail.sessionId));
      if (detail.sessionId && isKnownSidechat) {
        if (
          detail.kind === "assistant_final" ||
          detail.kind === "error" ||
          detail.kind === "cancelled"
        ) {
          setSidechats((prev) =>
            prev.map((s) => (s.id === detail.sessionId ? { ...s, status: "idle" } : s)),
          );
          void loadEventsForSidechat(detail.sessionId);
          void loadSidechats();
        } else if (
          detail.kind === "tool_start" ||
          detail.kind === "tool_end" ||
          detail.kind === "user_msg"
        ) {
          void loadEventsForSidechat(detail.sessionId);
          void loadSidechats();
        } else if (detail.kind === "session_deleted") {
          void loadSidechats({ selectLatestOpen: true });
        }
      }
    };
    window.addEventListener(SIDECHAT_WS_EVENT, onWsEvent);
    return () => window.removeEventListener(SIDECHAT_WS_EVENT, onWsEvent);
  }, [parentSessionId, sidechats, loadSidechats, loadEventsForSidechat]);

  // Merge durable events with live hydrated terminal events from liveStreamStore
  const mergedEvents = useMemo(() => {
    if (!activeSidechat) return [];
    const base = eventsBySidechat[activeSidechat.id] ?? [];
    const hydrated = liveSnapshot.liveDurableEvents ?? [];
    if (hydrated.length === 0) return base;
    const seen = new Set(base.map((e) => e.eventId));
    const combined = [...base];
    for (const h of hydrated) {
      if (!seen.has(h.eventId)) {
        seen.add(h.eventId);
        combined.push(h);
      }
    }
    combined.sort((a, b) => a.seq - b.seq);
    return combined;
  }, [activeSidechat, eventsBySidechat, liveSnapshot.liveDurableEvents]);

  const turns = useMemo(() => buildConversationTimeline(mergedEvents), [mergedEvents]);

  const latestTurn = turns.length > 0 ? turns[turns.length - 1] : null;
  const latestTurnTerminated = Boolean(
    latestTurn && (latestTurn.assistantFinal || latestTurn.error),
  );
  const hasLiveStreamingChunks =
    liveSnapshot.liveText.length > 0 || liveSnapshot.liveThinking.length > 0;
  const isActiveSidechatStreaming = Boolean(
    activeSidechat &&
      (hasLiveStreamingChunks ||
        (isSessionTurnActive(activeSidechat.status) && !latestTurnTerminated)),
  );

  // Auto-scroll isolated sidechat stream on new messages/deltas
  useEffect(() => {
    const el = streamRef.current;
    if (!el || !active) return;
    el.scrollTop = el.scrollHeight;
  }, [active, turns.length, liveSnapshot.liveText, liveSnapshot.liveThinking, optimisticUserText]);

  // Auto-resize compact textarea
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(140, Math.max(40, ta.scrollHeight))}px`;
  }, [inputText]);

  const focusComposerSoon = useCallback(() => {
    requestAnimationFrame(() => {
      textareaRef.current?.focus();
    });
  }, []);

  // Send turn (lazily creates sidechat if currently on blank draft tab!)
  const sendQuestion = useCallback(
    async (overrideQuestion?: string, opts?: { forceNewTab?: boolean }) => {
      if (!parentSessionId || !session) return;
      if (session.edgeKind === "sidechat") {
        toast.error("旁聊里不能再开旁聊");
        return;
      }
      const rawQ = (overrideQuestion ?? inputText).trim();
      const activeCites = overrideQuestion !== undefined ? [] : citations;
      if (!rawQ && activeCites.length === 0) return;

      const composedPrompt = formatCitationsForPrompt(activeCites, rawQ);
      setSending(true);
      if (overrideQuestion === undefined) {
        setInputText("");
        setCitations([]);
        setCitesExpanded(false);
      }

      try {
        let targetSidechat = opts?.forceNewTab ? null : activeSidechat;
        if (!targetSidechat) {
          const created = await createSidechat(hubUrl, parentSessionId, {
            firstQuestion: rawQ || activeCites[0]?.text || "旁聊提问",
            ...(draftProvider ? { provider: draftProvider } : {}),
            ...(draftModel ? { model: draftModel } : {}),
            ...(draftEffort ? { effort: draftEffort } : {}),
            canRun: parentIsReadOnly ? false : draftCanRun,
          });
          targetSidechat = created.sidechat;
          setSidechats((prev) => [created.sidechat, ...prev.filter((s) => s.id !== created.sidechat.id)]);
          setActiveTabId(created.sidechat.id);
          setShowDraftTab(false);
        }

        const sid = targetSidechat.id;
        setOptimisticUserText({ sidechatId: sid, text: composedPrompt });
        setSidechats((prev) =>
          prev.map((s) => (s.id === sid ? { ...s, status: "running", closed: false } : s)),
        );

        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(sid)}/turns`, {
          method: "POST",
          headers: {
            "x-caller-id": "nous-cockpit-sidechat",
            "idempotency-key": `side_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
          },
          body: JSON.stringify({
            userPrompt: composedPrompt,
            ...(session.worktreePath ? { cwd: session.worktreePath } : {}),
          }),
        });
        await loadEventsForSidechat(sid);
        void loadSidechats();
      } catch (err) {
        setOptimisticUserText(null);
        toast.error(err instanceof Error ? err.message : "旁聊发送失败");
      } finally {
        setSending(false);
      }
    },
    [
      activeSidechat,
      citations,
      draftCanRun,
      draftEffort,
      draftModel,
      draftProvider,
      hubUrl,
      inputText,
      loadEventsForSidechat,
      loadSidechats,
      parentIsReadOnly,
      parentSessionId,
      session,
    ],
  );

  const processOpenSidechatDetail = useCallback(
    (detail: OpenSidechatEventDetail) => {
      if (detail.parentSessionId && parentSessionId && detail.parentSessionId !== parentSessionId) {
        return;
      }
      if (!markOpenSidechatConsumed(detail._eventId)) {
        return;
      }
      if (detail.newTab) {
        setShowDraftTab(true);
        setActiveTabId(DRAFT_TAB_ID);
      }
      if (detail.cite) {
        setCitations((prev) => {
          if (prev.some((c) => c.text === detail.cite!.text)) return prev;
          return [...prev, detail.cite!];
        });
      }
      if (detail.prompt && detail.autoSubmit) {
        void sendQuestion(detail.prompt, { forceNewTab: Boolean(detail.newTab) });
      } else if (detail.prompt) {
        setInputText(detail.prompt);
      }
      if (detail.focusComposer !== false) {
        focusComposerSoon();
      }
    },
    [focusComposerSoon, parentSessionId, sendQuestion],
  );

  // Listen for `nous:open-sidechat` events (slash /side /btw, selection pill, header toggle, Cmd+Opt+S)
  useEffect(() => {
    const onOpenSidechat = (ev: Event) => {
      const detail = (ev as CustomEvent<OpenSidechatEventDetail>).detail ?? {};
      processOpenSidechatDetail(detail);
    };
    window.addEventListener(OPEN_SIDECHAT_EVENT, onOpenSidechat);
    // Drain any queued event dispatched just before lazy pane mounted
    if (active && parentSessionId) {
      const queued = consumePendingOpenSidechatEvents(parentSessionId);
      for (const item of queued) {
        // Already marked consumed inside consumePendingOpenSidechatEvents; omit _eventId for execution
        const { _eventId: _ignored, ...rest } = item;
        processOpenSidechatDetail(rest);
      }
    }
    return () => window.removeEventListener(OPEN_SIDECHAT_EVENT, onOpenSidechat);
  }, [active, parentSessionId, processOpenSidechatDetail]);

  // Focus composer when pane becomes active
  useEffect(() => {
    if (active && parentSessionId) {
      focusComposerSoon();
    }
  }, [active, parentSessionId, focusComposerSoon]);

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      if (tabId === DRAFT_TAB_ID) {
        setShowDraftTab(false);
        if (openSidechats.length > 0) {
          setActiveTabId(openSidechats[0]!.id);
        }
        return;
      }
      // Optimistically mark closed without deleting history or cancelling in-flight reply
      setSidechats((prev) => prev.map((s) => (s.id === tabId ? { ...s, closed: true } : s)));
      if (activeTabId === tabId) {
        const remaining = openSidechats.filter((s) => s.id !== tabId);
        if (remaining.length > 0) {
          setActiveTabId(remaining[0]!.id);
        } else {
          setShowDraftTab(true);
          setActiveTabId(DRAFT_TAB_ID);
        }
      }
      try {
        await updateSidechat(hubUrl, tabId, { closed: true });
        void loadSidechats();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "关闭旁聊标签失败");
        void loadSidechats();
      }
    },
    [activeTabId, hubUrl, loadSidechats, openSidechats],
  );

  const handleReopenFromHistory = useCallback(
    async (sidechatId: string) => {
      setHistoryOpen(false);
      setSidechats((prev) => prev.map((s) => (s.id === sidechatId ? { ...s, closed: false } : s)));
      setActiveTabId(sidechatId);
      setShowDraftTab(false);
      try {
        await updateSidechat(hubUrl, sidechatId, { closed: false });
        void loadSidechats();
        void loadEventsForSidechat(sidechatId);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "重新打开旁聊失败");
        void loadSidechats();
      }
    },
    [hubUrl, loadEventsForSidechat, loadSidechats],
  );

  const handleDeleteFromHistory = useCallback(
    async (sidechatId: string) => {
      try {
        await deleteSidechat(hubUrl, sidechatId);
        setSidechats((prev) => prev.filter((s) => s.id !== sidechatId));
        toast.success("已删除旁聊记录");
        void loadSidechats();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除旁聊失败");
      }
    },
    [hubUrl, loadSidechats],
  );

  const handleToggleCanRun = useCallback(async () => {
    if (parentIsReadOnly || togglingCanRun) return;
    if (!activeSidechat) {
      setDraftCanRun((v) => !v);
      return;
    }
    const nextVal = !activeSidechat.canRun;
    setTogglingCanRun(true);
    setSidechats((prev) =>
      prev.map((s) => (s.id === activeSidechat.id ? { ...s, canRun: nextVal } : s)),
    );
    try {
      const res = await updateSidechat(hubUrl, activeSidechat.id, { canRun: nextVal });
      setSidechats((prev) =>
        prev.map((s) => (s.id === activeSidechat.id ? res.sidechat : s)),
      );
      toast.success(nextVal ? "已开启旁聊命令执行 (L1 上限)" : "已切换回只读模式 (L0)");
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新权限失败");
      void loadSidechats();
    } finally {
      setTogglingCanRun(false);
    }
  }, [activeSidechat, hubUrl, loadSidechats, parentIsReadOnly, togglingCanRun]);

  const handleSwitchSidechatModel = useCallback(
    async (nextProvider: string, nextModel: string, nextEffort?: string) => {
      const resolvedEffort = nextEffort ?? (activeSidechat?.effort || draftEffort || "medium");
      if (!activeSidechat) {
        setDraftProvider(nextProvider);
        setDraftModel(nextModel);
        setDraftEffort(resolvedEffort);
        setModelPopoverOpen(false);
        return;
      }
      try {
        await hubFetch(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(activeSidechat.id)}/switch-model`,
          {
            method: "POST",
            body: JSON.stringify({
              provider: nextProvider,
              model: nextModel,
              effort: resolvedEffort,
            }),
          },
        );
        setSidechats((prev) =>
          prev.map((s) =>
            s.id === activeSidechat.id
              ? { ...s, provider: nextProvider, model: nextModel, effort: resolvedEffort }
              : s,
          ),
        );
        setModelPopoverOpen(false);
        toast.success(`旁聊模型已切换为 ${nextModel}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换旁聊模型失败");
      }
    },
    [activeSidechat, draftEffort, hubUrl],
  );

  const handleStopGeneration = useCallback(async () => {
    if (!activeSidechat) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeSidechat.id)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "sidechat_user_cancel" }),
      });
      void loadSidechats();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "停止生成失败");
    }
  }, [activeSidechat, hubUrl, loadSidechats]);

  const hasAssistantResponse = useMemo(
    () => turns.some((t) => Boolean(t.assistantFinal?.finalText?.trim())),
    [turns],
  );

  const handleBringBack = useCallback(async () => {
    if (!activeSidechat || !parentSessionId || isActiveSidechatStreaming || !hasAssistantResponse) {
      return;
    }
    const transcript = formatSidechatBringBackText(turns, activeSidechat.title);
    if (!transcript) return;
    dispatchInsertComposerRef({
      text: transcript,
      sessionId: parentSessionId,
      mode: "append",
    });
    toast.success("旁聊已带回主对话输入框，随下一条消息一并发送");
    await handleCloseTab(activeSidechat.id);
  }, [
    activeSidechat,
    handleCloseTab,
    hasAssistantResponse,
    isActiveSidechatStreaming,
    parentSessionId,
    turns,
  ]);

  const handleCaptureKnowledge = useCallback(() => {
    const latestAssistant = [...turns]
      .reverse()
      .find((t) => t.assistantFinal?.finalText?.trim())?.assistantFinal?.finalText;
    if (!latestAssistant) return;
    setCapturePrefill(
      buildQuickCapturePrefillFromChatMessage({
        text: latestAssistant,
        role: "assistant",
        sessionId: activeSidechat?.id ?? parentSessionId,
        botId: session?.botId ?? bot?.id ?? null,
        projectId: session?.projectId ?? null,
      }),
    );
    setCaptureModalOpen(true);
  }, [activeSidechat?.id, bot?.id, parentSessionId, session?.botId, session?.projectId, turns]);

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (imeGuard.isImeEnterOrComposing(e)) return;
      if (shouldTriggerComposerSend(e, "enter")) {
        e.preventDefault();
        if (!sending && !isActiveSidechatStreaming) {
          void sendQuestion();
        }
      }
    },
    [imeGuard, isActiveSidechatStreaming, sendQuestion, sending],
  );

  // Filter provider catalog to models available on parent's node (falling back to full catalog if none reported)
  const availableProviders = useMemo(() => {
    const targetNodeId = session?.nodeId ?? node?.id ?? null;
    if (targetNodeId) {
      const onNode = providerCatalog.filter((p) => p.availableOnNodes.includes(targetNodeId));
      if (onNode.length > 0) return onNode;
    }
    return providerCatalog;
  }, [node?.id, providerCatalog, session?.nodeId]);

  const currentProvider = activeSidechat?.provider ?? draftProvider;
  const currentModel = activeSidechat?.model ?? draftModel;
  const currentEffort = activeSidechat?.effort ?? draftEffort;
  const currentCanRun = activeSidechat ? activeSidechat.canRun : draftCanRun;
  const isCrossModel = Boolean(
    session && currentModel && currentModel !== session.model,
  );

  // Tab strip visibility: hidden cleanly when only 1 untouched blank draft & 0 closed sidechats
  const showTabStrip = openSidechats.length > 0 || closedSidechats.length > 0;
  const starterChips = useMemo(() => buildSidechatStarterChips(session), [session]);

  if (!active) {
    return null;
  }

  if (!session) {
    return (
      <div className="sidechat-pane" data-testid="sidechat-pane">
        <div className="sidechat-empty-state" data-testid="sidechat-empty-state">
          <div className="sidechat-empty-icon">
            <MessagesSquare size={20} />
          </div>
          <h3 className="sidechat-empty-title">旁聊</h3>
          <p className="sidechat-empty-desc">
            请先打开一个主会话，即可在右侧随时发起不打断主流程的上下文旁聊。
          </p>
        </div>
      </div>
    );
  }

  return (
    <div className="sidechat-pane" data-testid="sidechat-pane">
      {/* 1. Compact Multi-Tab Strip */}
      {showTabStrip && (
        <div className="sidechat-tab-strip" data-testid="sidechat-tab-strip">
          <div className="sidechat-tabs-scroll" role="tablist" aria-label="旁聊标签页">
            {openSidechats.map((sc) => {
              const isSelected = activeTabId === sc.id;
              const isGenerating = isSessionTurnActive(sc.status);
              const hasUnread = unreadIds.has(sc.id);
              const label = deriveSidechatDisplayTitle(sc);
              return (
                <div
                  key={sc.id}
                  role="tab"
                  tabIndex={0}
                  aria-selected={isSelected}
                  data-active={isSelected ? "true" : "false"}
                  data-testid={`sidechat-tab-${sc.id}`}
                  className="sidechat-tab"
                  title={label}
                  onClick={() => {
                    setActiveTabId(sc.id);
                    setShowDraftTab(false);
                  }}
                  onMouseDown={(e) => {
                    if (e.button === 1) {
                      e.preventDefault();
                      void handleCloseTab(sc.id);
                    }
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter" || e.key === " ") {
                      e.preventDefault();
                      setActiveTabId(sc.id);
                      setShowDraftTab(false);
                    }
                  }}
                >
                  {isGenerating ? (
                    <Loader2 size={11} className="nous-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
                  ) : hasUnread ? (
                    <span className="sidechat-tab-unread-dot" aria-label="有新回复" />
                  ) : null}
                  <span className="sidechat-tab-title">{label}</span>
                  <button
                    type="button"
                    data-testid={`sidechat-tab-close-${sc.id}`}
                    className="sidechat-tab-close"
                    aria-label={`关闭旁聊 ${label}`}
                    title="关闭标签（保留历史记录）"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCloseTab(sc.id);
                    }}
                  >
                    <X size={11} />
                  </button>
                </div>
              );
            })}

            {showDraftTab && (
              <div
                role="tab"
                tabIndex={0}
                aria-selected={activeTabId === DRAFT_TAB_ID}
                data-active={activeTabId === DRAFT_TAB_ID ? "true" : "false"}
                data-testid="sidechat-tab-draft"
                className="sidechat-tab"
                onClick={() => setActiveTabId(DRAFT_TAB_ID)}
              >
                <span className="sidechat-tab-title">新旁聊</span>
                {openSidechats.length > 0 && (
                  <button
                    type="button"
                    className="sidechat-tab-close"
                    aria-label="关闭草稿标签"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCloseTab(DRAFT_TAB_ID);
                    }}
                  >
                    <X size={11} />
                  </button>
                )}
              </div>
            )}
          </div>

          <div className="sidechat-tab-strip-actions">
            <button
              type="button"
              data-testid="sidechat-new-tab-btn"
              className="sidechat-strip-icon-btn"
              title="新建空白旁聊标签"
              aria-label="新建空白旁聊标签"
              onClick={() => {
                setShowDraftTab(true);
                setActiveTabId(DRAFT_TAB_ID);
                focusComposerSoon();
              }}
            >
              <Plus size={13} />
            </button>

            <Popover.Root open={historyOpen} onOpenChange={setHistoryOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  data-testid="sidechat-history-btn"
                  className="sidechat-strip-icon-btn"
                  title={
                    closedSidechats.length > 0
                      ? `已关闭的历史旁聊 (${closedSidechats.length})`
                      : "历史旁聊记录"
                  }
                  aria-label="历史旁聊记录"
                >
                  <History size={13} />
                  {closedSidechats.length > 0 && (
                    <span style={{ fontSize: 10, fontVariantNumeric: "tabular-nums" }}>
                      {closedSidechats.length}
                    </span>
                  )}
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  data-testid="sidechat-history-popover"
                  className="sidechat-popover"
                  align="end"
                  sideOffset={5}
                >
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      padding: "3px 6px 5px",
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      borderBottom: "1px solid var(--border-hairline)",
                    }}
                  >
                    <span>已关闭的历史旁聊</span>
                    <span>{closedSidechats.length}</span>
                  </div>
                  {closedSidechats.length === 0 ? (
                    <div
                      style={{
                        padding: "14px 8px",
                        textAlign: "center",
                        fontSize: 11.5,
                        color: "var(--text-muted)",
                      }}
                    >
                      暂无已关闭的旁聊记录
                    </div>
                  ) : (
                    closedSidechats.map((sc) => {
                      const label = deriveSidechatDisplayTitle(sc);
                      return (
                        <div
                          key={sc.id}
                          data-testid={`sidechat-history-item-${sc.id}`}
                          className="sidechat-history-item"
                          onClick={() => void handleReopenFromHistory(sc.id)}
                        >
                          <div style={{ minWidth: 0, flex: 1 }}>
                            <div
                              style={{
                                fontSize: 12,
                                fontWeight: 550,
                                color: "var(--text-primary)",
                                overflow: "hidden",
                                textOverflow: "ellipsis",
                                whiteSpace: "nowrap",
                              }}
                              title={label}
                            >
                              {label}
                            </div>
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                gap: 6,
                                fontSize: 10.5,
                                color: "var(--text-muted)",
                                marginTop: 2,
                              }}
                            >
                              <span className="mono">{sc.model}</span>
                              <span>·</span>
                              <span>{sc.turnCount} 轮</span>
                              <span>·</span>
                              <Clock size={10} />
                              <span>{formatRelativeCompactTime(sc.updatedAt)}</span>
                            </div>
                          </div>
                          <button
                            type="button"
                            data-testid={`sidechat-history-delete-${sc.id}`}
                            className="sidechat-history-delete"
                            title="永久删除此旁聊"
                            aria-label={`永久删除 ${label}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDeleteFromHistory(sc.id);
                            }}
                          >
                            <Trash2 size={12} />
                          </button>
                        </div>
                      );
                    })
                  )}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>
          </div>
        </div>
      )}

      {/* 2. Live Context Awareness Bar */}
      <div className="sidechat-context-bar" data-testid="sidechat-context-badge">
        <div className="sidechat-context-left">
          <span>实时同步主会话 · 第 {session.turnCount} 轮</span>
          {isParentStreaming && (
            <span className="sidechat-live-pill">
              <span className="sidechat-pulse-dot" aria-hidden="true" />
              <span>主会话运行中</span>
            </span>
          )}
          {isCrossModel && (
            <span className="sidechat-meta-pill" title={`独立模型：${currentModel}（主会话为 ${session.model}）`}>
              <Sparkles size={10} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>跨模型 · {currentModel}</span>
            </span>
          )}
        </div>
        {!currentCanRun && (
          <span className="sidechat-meta-pill" title="只读模式 · 仅查看代码与会话">
            <Lock size={10} />
            <span>只读 L0</span>
          </span>
        )}
      </div>

      {/* 3. Isolated Conversation Stream */}
      <div ref={streamRef} className="sidechat-stream" data-testid="sidechat-stream">
        {loadingList && sidechats.length === 0 ? (
          <div style={{ padding: 20, display: "flex", justifyContent: "center", color: "var(--text-muted)" }}>
            <Loader2 size={16} className="nous-spin" />
          </div>
        ) : !activeSidechat || (turns.length === 0 && !optimisticUserText && !isActiveSidechatStreaming) ? (
          <div className="sidechat-empty-state" data-testid="sidechat-empty-state">
            <div className="sidechat-empty-icon">
              <MessagesSquare size={20} />
            </div>
            <h3 className="sidechat-empty-title">旁聊</h3>
            <p className="sidechat-empty-desc">
              围绕当前会话自由提问、审视进展或核查代码，不会打断主会话执行
            </p>
            {starterChips.length > 0 && (
              <div className="sidechat-starter-list">
                {starterChips.map((chip) => (
                  <button
                    key={chip.id}
                    type="button"
                    data-testid="sidechat-starter-chip"
                    className="sidechat-starter-chip"
                    onClick={() => void sendQuestion(chip.prompt)}
                  >
                    {chip.label}
                  </button>
                ))}
              </div>
            )}
          </div>
        ) : (
          <>
            {loadingEvents && turns.length === 0 && (
              <div style={{ display: "flex", justifyContent: "center", padding: 12, color: "var(--text-muted)" }}>
                <Loader2 size={15} className="nous-spin" />
              </div>
            )}
            {turns.map((turn) => (
              <SidechatTurnItem
                key={turn.turnIndex}
                turn={turn}
                theme={theme}
                onOpenFile={onOpenFile}
                onOpenWebPreview={onOpenWebPreview}
                linkContext={linkContext}
              />
            ))}

            {optimisticUserText &&
              optimisticUserText.sidechatId === activeSidechat?.id &&
              !turns.some((t) => t.userEvent?.text === optimisticUserText.text) && (
                <div className="sidechat-msg-user-wrap">
                  <div className="sidechat-msg-user-bubble">
                    {splitStoredUserCitations(optimisticUserText.text).question ||
                      optimisticUserText.text}
                  </div>
                </div>
              )}

            {isActiveSidechatStreaming && (
              <div className="sidechat-msg-assistant" data-testid="sidechat-live-stream">
                {liveSnapshot.liveThinking && (
                  <div className="sidechat-thinking-box">{liveSnapshot.liveThinking}</div>
                )}
                {liveSnapshot.liveText ? (
                  <MarkdownRenderer
                    content={liveSnapshot.liveText}
                    eventId={`sidechat_live_${activeSidechat?.id ?? "draft"}`}
                    streaming={true}
                    theme={theme}
                    onFileClick={onOpenFile}
                    onWebPreviewClick={onOpenWebPreview}
                    linkContext={linkContext}
                  />
                ) : (
                  <div
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 6,
                      fontSize: 12,
                      color: "var(--text-muted)",
                    }}
                  >
                    <Loader2 size={13} className="nous-spin" />
                    <span>旁聊思考中…</span>
                  </div>
                )}
              </div>
            )}
          </>
        )}
      </div>

      {/* 4. Stackable Selection Quote Chips (NEVER dumps raw `> ` markdown into textarea!) */}
      {citations.length > 0 && (
        <div className="sidechat-cite-tray">
          <div
            className="sidechat-cite-pill-row"
            onMouseEnter={() => setCitesHovered(true)}
            onMouseLeave={() => setCitesHovered(false)}
          >
            <div className="sidechat-cite-pill" data-testid="sidechat-cite-pill">
              <button
                type="button"
                data-testid="sidechat-cite-expand"
                className="sidechat-cite-expand-btn"
                onClick={() => setCitesExpanded((v) => !v)}
              >
                <Quote size={11} />
                <span>已选 {citations.length} 段引用</span>
                {citesExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
              <button
                type="button"
                data-testid="sidechat-cite-clear"
                className="sidechat-cite-clear-btn"
                aria-label="清空全部引用"
                title="清空全部引用"
                onClick={() => {
                  setCitations([]);
                  setCitesExpanded(false);
                }}
              >
                <X size={11} />
              </button>
            </div>

            {citesHovered && !citesExpanded && (
              <div className="sidechat-cite-hover-card" data-testid="sidechat-cite-hover-preview">
                {citations.slice(0, 4).map((c, idx) => (
                  <div
                    key={c.id}
                    style={{
                      fontSize: 11,
                      color: "var(--text-secondary)",
                      borderLeft: "2px solid var(--accent-primary)",
                      paddingLeft: 6,
                      display: "-webkit-box",
                      WebkitLineClamp: 2,
                      WebkitBoxOrient: "vertical",
                      overflow: "hidden",
                    }}
                  >
                    #{idx + 1}: {c.text}
                  </div>
                ))}
                {citations.length > 4 && (
                  <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                    +{citations.length - 4} 段更多引用
                  </div>
                )}
              </div>
            )}
          </div>

          {citesExpanded && (
            <div className="sidechat-cite-expanded-list" data-testid="sidechat-cite-cards">
              {citations.map((c, idx) => (
                <div key={c.id} className="sidechat-cite-card" data-testid={`sidechat-cite-card-${idx}`}>
                  <div className="sidechat-cite-card-text">{c.text}</div>
                  <button
                    type="button"
                    data-testid={`sidechat-cite-remove-${idx}`}
                    className="sidechat-history-delete"
                    aria-label={`移除第 ${idx + 1} 段引用`}
                    title="移除此引用"
                    onClick={() =>
                      setCitations((prev) => prev.filter((item) => item.id !== c.id))
                    }
                  >
                    <X size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* 5. Action Bar + Compact Composer */}
      <div className="sidechat-composer-dock">
        <div className="sidechat-action-bar">
          <div className="sidechat-action-left">
            {hasAssistantResponse && (
              <>
                <button
                  type="button"
                  data-testid="sidechat-bring-back-btn"
                  className="sidechat-bring-back-btn"
                  disabled={isActiveSidechatStreaming}
                  title={
                    isActiveSidechatStreaming
                      ? "生成完成后可将旁聊带回主对话输入框"
                      : "将本段旁聊整理并填入主对话输入框（不会自动发送）"
                  }
                  onClick={() => void handleBringBack()}
                >
                  <ArrowDownLeft size={12} />
                  <span>带回主对话</span>
                </button>
                <button
                  type="button"
                  data-testid="sidechat-capture-knowledge-btn"
                  className="sidechat-strip-icon-btn"
                  title="将旁聊结论沉淀到知识库 / 记忆"
                  aria-label="沉淀知识"
                  onClick={handleCaptureKnowledge}
                >
                  <BookmarkPlus size={13} />
                </button>
              </>
            )}
          </div>

          <div className="sidechat-action-right">
            <label
              className="sidechat-can-run-wrap"
              title={
                parentIsReadOnly
                  ? "主会话为只读权限，旁聊不可提权"
                  : currentCanRun
                    ? "已允许执行命令（受 L1 与主会话权限上限约束）"
                    : "只读模式 · 仅查看代码与会话"
              }
            >
              {currentCanRun ? (
                <Unlock size={11} style={{ color: "var(--accent-primary)" }} />
              ) : (
                <Lock size={11} style={{ color: "var(--text-muted)" }} />
              )}
              <span>允许执行</span>
              <button
                type="button"
                role="switch"
                aria-checked={currentCanRun}
                aria-label="允许执行"
                data-testid="sidechat-can-run-switch"
                className="sidechat-switch"
                disabled={parentIsReadOnly || togglingCanRun}
                title={
                  parentIsReadOnly
                    ? "主会话为只读权限，旁聊不可提权"
                    : currentCanRun
                      ? "点击切回只读模式"
                      : "只读模式 · 仅查看代码与会话"
                }
                onClick={() => void handleToggleCanRun()}
              >
                <span className="sidechat-switch-thumb" />
              </button>
            </label>
          </div>
        </div>

        <div className="sidechat-composer-box">
          <textarea
            ref={textareaRef}
            data-testid="sidechat-composer-input"
            className="sidechat-textarea"
            rows={1}
            placeholder="在旁聊中提问…"
            value={inputText}
            onChange={(e) => setInputText(e.target.value)}
            {...imeGuard.compositionProps}
            onKeyDown={handleComposerKeyDown}
          />

          <div className="sidechat-composer-toolbar">
            <Popover.Root open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  data-testid="sidechat-model-picker"
                  className="sidechat-model-picker-btn"
                  title={`独立切换旁聊模型 (${currentProvider} / ${currentModel} · 思考强度: ${currentEffort})`}
                >
                  <Cpu size={11} style={{ flexShrink: 0 }} />
                  <span className="sidechat-model-picker-label">
                    {currentModel || "默认模型"}
                  </span>
                  <ChevronDown size={11} style={{ flexShrink: 0, opacity: 0.7 }} />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  data-testid="sidechat-model-popover"
                  className="sidechat-popover"
                  align="start"
                  side="top"
                  sideOffset={6}
                >
                  <div
                    style={{
                      padding: "4px 6px 6px",
                      fontSize: 11,
                      fontWeight: 600,
                      color: "var(--text-muted)",
                      borderBottom: "1px solid var(--border-hairline)",
                    }}
                  >
                    独立选择旁聊模型（不影响主会话）
                  </div>

                  {/* Effort selector */}
                  <div style={{ display: "flex", alignItems: "center", gap: 4, padding: "4px 4px 6px" }}>
                    <span style={{ fontSize: 11, color: "var(--text-muted)", marginRight: 4 }}>强度:</span>
                    {EFFORT_OPTIONS.map((eff) => (
                      <button
                        key={eff.id}
                        type="button"
                        data-testid={`sidechat-effort-${eff.id}`}
                        className="ui-btn ui-btn-xs"
                        style={{
                          padding: "1px 7px",
                          fontSize: 10.5,
                          background: currentEffort === eff.id ? "var(--accent-soft)" : undefined,
                          color: currentEffort === eff.id ? "var(--accent-primary)" : undefined,
                          borderColor: currentEffort === eff.id ? "var(--accent-primary)" : undefined,
                        }}
                        onClick={() =>
                          void handleSwitchSidechatModel(currentProvider, currentModel, eff.id)
                        }
                      >
                        {eff.label}
                      </button>
                    ))}
                  </div>

                  {availableProviders.map((prov) => (
                    <div key={prov.id} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <div
                        style={{
                          padding: "4px 6px 2px",
                          fontSize: 10.5,
                          fontWeight: 600,
                          color: "var(--text-muted)",
                        }}
                      >
                        {prov.label}
                      </div>
                      {prov.models.map((m) => {
                        const isPicked = currentProvider === prov.id && currentModel === m.id;
                        return (
                          <button
                            key={`${prov.id}:${m.id}`}
                            type="button"
                            data-testid={`sidechat-model-option-${prov.id}:${m.id}`}
                            data-model-id={m.id}
                            className="sidechat-history-item"
                            style={{
                              border: "none",
                              background: isPicked ? "var(--accent-soft)" : "transparent",
                              color: isPicked ? "var(--accent-primary)" : "var(--text-primary)",
                              fontSize: 11.5,
                              fontWeight: isPicked ? 600 : 500,
                              textAlign: "left",
                              width: "100%",
                            }}
                            onClick={() =>
                              void handleSwitchSidechatModel(prov.id, m.id, currentEffort)
                            }
                          >
                            <span>{m.label}</span>
                            <span className="mono" style={{ fontSize: 10, color: "var(--text-muted)" }}>
                              {m.id}
                            </span>
                          </button>
                        );
                      })}
                    </div>
                  ))}
                </Popover.Content>
              </Popover.Portal>
            </Popover.Root>

            {isActiveSidechatStreaming ? (
              <button
                type="button"
                data-testid="sidechat-stop-btn"
                className="sidechat-stop-btn"
                onClick={() => void handleStopGeneration()}
              >
                <Square size={11} />
                <span>停止</span>
              </button>
            ) : (
              <button
                type="button"
                data-testid="sidechat-send-btn"
                className="sidechat-send-btn"
                disabled={sending || (!inputText.trim() && citations.length === 0)}
                onClick={() => void sendQuestion()}
              >
                {sending ? <Loader2 size={12} className="nous-spin" /> : <Send size={12} />}
                <span>发送</span>
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Reuse existing QuickKnowledgeCaptureModal for one-click knowledge capture */}
      {captureModalOpen && capturePrefill && (
        <QuickKnowledgeCaptureModal
          open={captureModalOpen}
          onClose={() => setCaptureModalOpen(false)}
          hubUrl={hubUrl}
          bots={bots}
          prefill={capturePrefill}
          onSaved={() => {
            onRefresh?.();
          }}
        />
      )}
    </div>
  );
}

export const InspectorSidechatPane = memo(InspectorSidechatPaneInner);
