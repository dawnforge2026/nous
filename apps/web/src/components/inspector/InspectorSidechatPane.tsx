import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  AlertTriangle,
  ArrowDown,
  ArrowDownLeft,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Cpu,
  History,
  Info,
  Loader2,
  Lock,
  MessagesSquare,
  Plus,
  Quote,
  RefreshCw,
  Send,
  ShieldAlert,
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
  type SessionSummary,
  type SidechatSummary,
} from "../../lib/api.js";
import {
  buildConversationTimeline,
  formatPolicyRejectionLabel,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
import { resolveScrollBottomPillState } from "../../lib/conversation-session-cache.js";
import {
  formatSendShortcutLabels,
  shouldTriggerComposerSend,
  useComposerSendShortcut,
  useImeCompositionGuard,
} from "../../lib/ime.js";
import type { ActiveLinkContext } from "../../lib/link-policy.js";
import { useSessionLiveStream, useSessionStreamMeta } from "../../lib/live-stream-store.js";
import { isSessionTurnActive } from "../../lib/rollback-ux.js";
import { getInspectorPaneState, patchInspectorPaneState } from "../../lib/ui-prefs.js";
import {
  dispatchInsertComposerRef,
  formatContextWindowBadge,
  shouldShowModelIdSubtitle,
} from "../conversation/ConversationComposer.js";
import {
  formatProviderShortBadge,
  reconcileEffortForProvider,
  resolveModelEffortState,
  useProviderModelCatalog,
} from "../conversation/useSessionNativeCapabilities.js";
import {
  PROGRAMMATIC_SCROLL_GUARD_MS,
  resolveScrollLockStateOnScroll,
} from "../conversation/useConversationStream.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  buildQuickCapturePrefillFromChatMessage,
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import {
  buildSidechatStarterChips,
  classifySidechatTools,
  consumePendingOpenSidechatEvents,
  deriveSidechatDisplayTitle,
  dispatchSidechatStatusSummary,
  formatCitationsForPrompt,
  formatRelativeCompactTime,
  formatSidechatBringBackText,
  formatSidechatSingleReplyBringBackText,
  getValidSidechatTurns,
  markOpenSidechatConsumed,
  OPEN_SIDECHAT_EVENT,
  SIDECHAT_WS_EVENT,
  splitStoredUserCitations,
  type OpenSidechatEventDetail,
  type SidechatCitation,
  type SidechatWsEventDetail,
} from "./sidechat-helpers.js";

const EFFORT_LABELS: Readonly<Record<string, string>> = {
  off: "关",
  minimal: "极低",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "极高",
  max: "最大",
};

export interface InspectorSidechatPaneProps {
  active: boolean;
  hubUrl: string;
  theme: "light" | "dark";
  session: SessionSummary | null;
  bot: BotSummary | null;
  node: NodeSummary | null;
  bots: BotSummary[];
  reconnectTick?: number;
  linkContext?: ActiveLinkContext;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  onRefresh?: () => void;
}

const DRAFT_TAB_ID = "__draft__";

export interface SidechatTurnItemProps {
  turn: ConversationTurn;
  theme: "light" | "dark";
  canRun?: boolean;
  parentIsReadOnly?: boolean;
  isStreaming?: boolean;
  busyAction?: boolean;
  onEnableCanRun?: () => void;
  onEnableCanRunAndRetry?: (promptText: string) => void;
  onBringBackSingle?: (assistantText: string) => void;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
}

export function SidechatTurnItem({
  turn,
  theme,
  canRun = false,
  parentIsReadOnly = false,
  isStreaming = false,
  busyAction = false,
  onEnableCanRun,
  onEnableCanRunAndRetry,
  onBringBackSingle,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: SidechatTurnItemProps) {
  const [toolsExpanded, setToolsExpanded] = useState(false);
  const [copiedPartial, setCopiedPartial] = useState(false);
  const rawUserText = turn.userEvent?.text ?? "";
  const parsedUser = useMemo(() => splitStoredUserCitations(rawUserText), [rawUserText]);

  const policyRejections = turn.assistantFinal?.policyRejections ?? [];
  const finalText = turn.assistantFinal?.finalText ?? "";
  const hasSettledFinalText = finalText.trim().length > 0;
  const preservedPartialText =
    !isStreaming &&
    !turn.assistantFinal &&
    turn.error?.partialText &&
    turn.error.partialText.trim().length > 0
      ? turn.error.partialText
      : null;
  const hasSettledFinalArtifacts = Boolean(turn.assistantFinal?.artifacts?.length);
  const hasErroredTools = turn.tools.some((t) => Boolean(t.isError) || t.status === "error");
  const isEmptySettledFinal = Boolean(
    !isStreaming &&
      turn.assistantFinal &&
      !hasSettledFinalText &&
      !hasSettledFinalArtifacts &&
      !turn.error &&
      !turn.cancelled,
  );
  const emptyDiagnosticKind: "policy_rejection" | "tool_error" | "empty" =
    policyRejections.length > 0
      ? "policy_rejection"
      : hasErroredTools
        ? "tool_error"
        : "empty";

  const hasL0Denial = policyRejections.some((r) => {
    const code = r.reason.trim().toLowerCase();
    return code === "l0_write_or_exec_denied" || code === "l0_write_denied";
  });
  const canOfferEnableCanRun = Boolean(hasL0Denial && !parentIsReadOnly && !canRun);

  const toolSummary = useMemo(
    () =>
      classifySidechatTools(turn.tools, {
        canRun,
        policyRejectionCount: policyRejections.length,
      }),
    [turn.tools, canRun, policyRejections.length],
  );

  const hasAssistantSection = Boolean(
    turn.tools.length > 0 ||
      turn.assistantFinal ||
      turn.error ||
      turn.cancelled ||
      turn.thinkingText,
  );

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

      {hasAssistantSection && (
        <div className="sidechat-msg-assistant">
          {turn.tools.length > 0 && (
            <div>
              <button
                type="button"
                data-testid={`sidechat-tool-pill-${turn.turnIndex}`}
                data-tone={toolSummary.tone}
                className={
                  toolSummary.tone === "warn"
                    ? "sidechat-tool-pill sidechat-tool-pill--warn"
                    : "sidechat-tool-pill"
                }
                onClick={() => setToolsExpanded((v) => !v)}
              >
                {toolSummary.tone === "warn" ? <ShieldAlert size={11} /> : <Wrench size={11} />}
                <span>{toolSummary.label}</span>
                {toolsExpanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              </button>
              {toolsExpanded && (
                <div className="sidechat-tool-list" data-testid={`sidechat-tool-list-${turn.turnIndex}`}>
                  {turn.tools.map((tool) => {
                    const isToolError = Boolean(tool.isError) || tool.status === "error";
                    const isToolRunning = tool.status === "running";
                    const statusText = isToolRunning
                      ? "进行中"
                      : isToolError
                        ? "被拦截/失败"
                        : tool.status === "cancelled"
                          ? "已取消"
                          : "完成";
                    const errorSnippet =
                      isToolError && tool.output?.trim()
                        ? tool.output.trim().slice(0, 280)
                        : "";
                    return (
                      <div
                        key={tool.callId}
                        data-testid={`sidechat-tool-row-${tool.callId}`}
                        data-status={isToolError ? "error" : tool.status}
                        className={
                          isToolError
                            ? "sidechat-tool-row sidechat-tool-row--error"
                            : "sidechat-tool-row"
                        }
                      >
                        <div className="sidechat-tool-row-head">
                          <span className="sidechat-tool-status-badge" data-status={isToolError ? "error" : tool.status}>
                            {isToolRunning ? (
                              <Loader2 size={10} className="nous-spin" />
                            ) : isToolError ? (
                              <AlertTriangle size={10} />
                            ) : (
                              <Check size={10} />
                            )}
                            <span>{statusText}</span>
                          </span>
                          <span className="mono sidechat-tool-name">{tool.label}</span>
                          {tool.detail && (
                            <span className="sidechat-tool-detail" title={tool.detail}>
                              {tool.detail.slice(0, 140)}
                            </span>
                          )}
                        </div>
                        {errorSnippet && (
                          <div className="mono sidechat-tool-error-output">{errorSnippet}</div>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* Non-empty reply with policy rejections: compact inline warning so denials are never swallowed */}
          {hasSettledFinalText && policyRejections.length > 0 && (
            <div
              className="sidechat-policy-inline-notice"
              data-testid="sidechat-policy-inline-notice"
            >
              <div className="sidechat-policy-inline-head">
                <ShieldAlert size={12} style={{ flexShrink: 0 }} />
                <span>本轮有 {policyRejections.length} 次工具调用触发安全策略拦截</span>
              </div>
              <div className="sidechat-policy-inline-list">
                {policyRejections.map((rej, idx) => (
                  <div
                    key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
                    data-testid="sidechat-policy-rejection-item"
                    className="sidechat-policy-inline-item"
                  >
                    <span style={{ fontWeight: 600 }}>{formatPolicyRejectionLabel(rej.reason)}</span>
                    <span className="mono sidechat-policy-code">{rej.reason}</span>
                    {rej.toolName && <span className="mono">· {rej.toolName}</span>}
                    {rej.summary && <span className="mono sidechat-policy-summary">{rej.summary}</span>}
                  </div>
                ))}
              </div>
              {canOfferEnableCanRun && onEnableCanRun && (
                <div className="sidechat-diagnostic-actions">
                  <button
                    type="button"
                    data-testid="sidechat-enable-can-run-btn"
                    className="sidechat-diagnostic-btn"
                    disabled={busyAction}
                    onClick={onEnableCanRun}
                  >
                    <Unlock size={11} />
                    <span>开启「允许执行」</span>
                  </button>
                </div>
              )}
            </div>
          )}

          {hasSettledFinalText && (
            <>
              <MarkdownRenderer
                content={finalText}
                eventId={`sidechat_turn_${turn.turnIndex}`}
                theme={theme}
                onFileClick={onOpenFile}
                onWebPreviewClick={onOpenWebPreview}
                linkContext={linkContext}
              />
              {!isStreaming && onBringBackSingle && (
                <div className="sidechat-msg-actions">
                  <button
                    type="button"
                    data-testid={`sidechat-bring-back-turn-${turn.turnIndex}`}
                    className="sidechat-msg-action-btn"
                    title="仅将此条旁聊结论填入主对话输入框（不会自动发送）"
                    onClick={() => onBringBackSingle(finalText)}
                  >
                    <ArrowDownLeft size={11} />
                    <span>带回此条</span>
                  </button>
                </div>
              )}
            </>
          )}

          {/* Empty settled turn diagnostic card (aligned with TurnBlock Wave 3.8) */}
          {isEmptySettledFinal && (
            <div
              data-testid="sidechat-empty-diagnostic-card"
              data-diagnostic-kind={emptyDiagnosticKind}
              className={
                emptyDiagnosticKind === "empty"
                  ? "sidechat-diagnostic-card"
                  : "sidechat-diagnostic-card sidechat-diagnostic-card--warn"
              }
            >
              {emptyDiagnosticKind === "policy_rejection" ? (
                <>
                  <div className="sidechat-diagnostic-title sidechat-diagnostic-title--warn">
                    <ShieldAlert size={13} style={{ flexShrink: 0 }} />
                    <span>触发安全策略拦截，本轮提前结束且未返回正文回复</span>
                  </div>
                  <div className="sidechat-diagnostic-list">
                    {policyRejections.map((rej, idx) => (
                      <div
                        key={`${rej.reason}_${rej.timestamp ?? idx}_${idx}`}
                        data-testid="sidechat-policy-rejection-item"
                        className="sidechat-diagnostic-item"
                      >
                        <div className="sidechat-diagnostic-item-head">
                          <span style={{ fontWeight: 600, color: "var(--text-primary)" }}>
                            {formatPolicyRejectionLabel(rej.reason)}
                          </span>
                          <span className="mono sidechat-policy-code">{rej.reason}</span>
                          {rej.toolName && (
                            <span className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)" }}>
                              · {rej.toolName}
                            </span>
                          )}
                        </div>
                        {rej.summary && (
                          <div className="mono sidechat-policy-summary">{rej.summary}</div>
                        )}
                        {rej.matchedPath && (
                          <div className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)", wordBreak: "break-all" }}>
                            受保护路径：{rej.matchedPath}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                  {canOfferEnableCanRun ? (
                    <div className="sidechat-diagnostic-actions">
                      {rawUserText && onEnableCanRunAndRetry && (
                        <button
                          type="button"
                          data-testid="sidechat-enable-can-run-retry-btn"
                          className="sidechat-diagnostic-btn sidechat-diagnostic-btn--primary"
                          disabled={busyAction}
                          onClick={() => onEnableCanRunAndRetry(rawUserText)}
                        >
                          <RefreshCw size={11} />
                          <span>开启「允许执行」并重试</span>
                        </button>
                      )}
                      {onEnableCanRun && (
                        <button
                          type="button"
                          data-testid="sidechat-enable-can-run-btn"
                          className="sidechat-diagnostic-btn"
                          disabled={busyAction}
                          onClick={onEnableCanRun}
                        >
                          <Unlock size={11} />
                          <span>开启「允许执行」</span>
                        </button>
                      )}
                    </div>
                  ) : hasL0Denial && parentIsReadOnly ? (
                    <div className="sidechat-diagnostic-hint">
                      主会话为只读权限（L0），旁聊不可开启命令执行；可改为结合主会话记录直接提问。
                    </div>
                  ) : (
                    <div className="sidechat-diagnostic-hint">
                      可展开上方工具记录查看拦截详情，或调整提问后重试。
                    </div>
                  )}
                </>
              ) : emptyDiagnosticKind === "tool_error" ? (
                <>
                  <div className="sidechat-diagnostic-title sidechat-diagnostic-title--warn">
                    <AlertTriangle size={13} style={{ flexShrink: 0 }} />
                    <span>本轮因工具执行报错提前结束，未返回正文回复</span>
                  </div>
                  <div className="sidechat-diagnostic-hint">
                    可展开上方工具记录查看报错详情，或重新发送提问。
                  </div>
                </>
              ) : (
                <div className="sidechat-diagnostic-title">
                  <Info size={13} style={{ flexShrink: 0 }} />
                  <span>本轮执行已结束，未返回正文内容</span>
                  {turn.assistantFinal?.stopReason && (
                    <span className="mono sidechat-policy-code">
                      {turn.assistantFinal.stopReason}
                    </span>
                  )}
                </div>
              )}
            </div>
          )}

          {preservedPartialText && (
            <div
              className="sidechat-partial-output-box"
              data-testid="sidechat-error-partial-text"
            >
              <div className="sidechat-partial-output-head">
                <span className="sidechat-partial-output-badge">
                  <AlertTriangle size={11} style={{ flexShrink: 0 }} />
                  <span>异常中断前已输出内容（部分回复）</span>
                </span>
                <button
                  type="button"
                  data-testid="sidechat-copy-partial-text-btn"
                  className="sidechat-msg-action-btn"
                  onClick={() => {
                    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
                      void navigator.clipboard.writeText(preservedPartialText).then(() => {
                        setCopiedPartial(true);
                        window.setTimeout(() => setCopiedPartial(false), 1500);
                      });
                    }
                  }}
                >
                  {copiedPartial ? <Check size={11} /> : <Copy size={11} />}
                  <span>{copiedPartial ? "已复制" : "复制"}</span>
                </button>
              </div>
              <MarkdownRenderer
                content={preservedPartialText}
                eventId={`sidechat_partial_${turn.turnIndex}`}
                theme={theme}
                onFileClick={onOpenFile}
                onWebPreviewClick={onOpenWebPreview}
                linkContext={linkContext}
              />
            </div>
          )}

          {turn.error && (
            <div className="sidechat-error-box" data-testid="sidechat-error-box">
              {turn.error.message || turn.error.code || "旁聊执行失败"}
            </div>
          )}

          {turn.cancelled && !turn.error && !hasSettledFinalText && !isEmptySettledFinal && (
            <div className="sidechat-diagnostic-card" data-testid="sidechat-cancelled-card">
              <div className="sidechat-diagnostic-title">
                <Info size={13} style={{ flexShrink: 0 }} />
                <span>本轮生成已取消</span>
              </div>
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
  reconnectTick = 0,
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

  const savedSidechatState = getInspectorPaneState(parentSessionId);
  const [sidechats, setSidechats] = useState<SidechatSummary[]>([]);
  const [loadingList, setLoadingList] = useState(false);
  const [activeTabId, setActiveTabId] = useState<string>(
    () => savedSidechatState?.sidechatActiveTabId ?? DRAFT_TAB_ID,
  );
  const [showDraftTab, setShowDraftTab] = useState<boolean>(
    () => savedSidechatState?.sidechatShowDraftTab ?? true,
  );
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
  const [sidechatProviderTab, setSidechatProviderTab] = useState<string>(
    session?.provider ?? bot?.defaultProvider ?? "",
  );
  const [sidechatPendingEffortByProvider, setSidechatPendingEffortByProvider] = useState<
    Record<string, string>
  >({});
  const [bringBackMenuOpen, setBringBackMenuOpen] = useState(false);
  const { providerCatalog, refreshProviderCatalog } = useProviderModelCatalog(hubUrl, {
    active,
    reconnectTick,
  });
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);
  const [captureModalOpen, setCaptureModalOpen] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const streamRef = useRef<HTMLDivElement | null>(null);
  const imeGuard = useImeCompositionGuard();
  const sendShortcut = useComposerSendShortcut();
  const sendShortcutLabels = useMemo(() => formatSendShortcutLabels(sendShortcut), [sendShortcut]);
  const [hydratedParentSessionId, setHydratedParentSessionId] = useState<string | null>(
    parentSessionId,
  );
  const [loadedSidechatsSessionId, setLoadedSidechatsSessionId] = useState<string | null>(null);
  const prevStatusMapRef = useRef<Map<string, string>>(new Map());
  const activeTabIdRef = useRef<string>(activeTabId);
  activeTabIdRef.current = activeTabId;

  // User-scroll reading lock & programmatic scroll guard for Side Chat
  const sidechatAtBottomRef = useRef(true);
  const sidechatLockedReadingRef = useRef(false);
  const sidechatLastUserIntentAtRef = useRef(0);
  const sidechatProgrammaticGuardUntilRef = useRef(0);
  const sidechatScrollbarDraggingRef = useRef(false);
  const sidechatSeenTurnsRef = useRef(0);
  const [showSidechatScrollBottomBtn, setShowSidechatScrollBottomBtn] = useState(false);
  const [sidechatHasNewReply, setSidechatHasNewReply] = useState(false);

  const openSidechats = useMemo(() => sidechats.filter((s) => !s.closed), [sidechats]);
  const closedSidechats = useMemo(() => sidechats.filter((s) => s.closed), [sidechats]);

  const activeSidechat = useMemo(
    () => (activeTabId !== DRAFT_TAB_ID ? sidechats.find((s) => s.id === activeTabId) ?? null : null),
    [activeTabId, sidechats],
  );

  // Isolated per-sidechat live streaming subscription (ZERO cross-talk with main session!)
  // Gate on `active` and use low-frequency `useSessionStreamMeta` for parent so a hidden kept-alive
  // SideChat pane stays at 0 re-renders/sec during main-session 60fps streaming.
  const liveSnapshot = useSessionLiveStream(active ? (activeSidechat?.id ?? null) : null);
  const parentStreamMeta = useSessionStreamMeta(active ? parentSessionId : null);
  const isParentStreaming = Boolean(
    session && (isSessionTurnActive(session.status) || parentStreamMeta.hasLiveContent),
  );

  // Persist active sidechat tab selection across Cmd+. toggles within the same parent session
  // (only after initial server sidechat list loads so fresh reloads never stamp default DRAFT_TAB_ID first)
  useEffect(() => {
    if (
      !parentSessionId ||
      hydratedParentSessionId !== parentSessionId ||
      loadedSidechatsSessionId !== parentSessionId
    ) {
      return;
    }
    patchInspectorPaneState(parentSessionId, {
      sidechatActiveTabId: activeTabId,
      sidechatShowDraftTab: showDraftTab,
    });
  }, [parentSessionId, hydratedParentSessionId, loadedSidechatsSessionId, activeTabId, showDraftTab]);

  // Sync draft defaults when parent session switches
  const prevParentSessionIdRef = useRef<string | null>(parentSessionId);
  useEffect(() => {
    setDraftProvider(session?.provider ?? bot?.defaultProvider ?? "");
    setDraftModel(session?.model ?? bot?.defaultModel ?? "");
    setDraftEffort(session?.effort ?? bot?.defaultEffort ?? "medium");
    if (prevParentSessionIdRef.current !== parentSessionId) {
      prevParentSessionIdRef.current = parentSessionId;
      const saved = getInspectorPaneState(parentSessionId);
      setDraftCanRun(false);
      setCitations([]);
      setCitesExpanded(false);
      setOptimisticUserText(null);
      setActiveTabId(saved?.sidechatActiveTabId ?? DRAFT_TAB_ID);
      setShowDraftTab(saved?.sidechatShowDraftTab ?? true);
      setUnreadIds(new Set());
      setLoadedSidechatsSessionId(null);
      setHydratedParentSessionId(parentSessionId);
    }
  }, [parentSessionId, session?.provider, session?.model, session?.effort, bot?.defaultProvider, bot?.defaultModel, bot?.defaultEffort]);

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
          const savedTab = getInspectorPaneState(parentSessionId)?.sidechatActiveTabId;
          if (savedTab && savedTab !== DRAFT_TAB_ID && openOnes.some((s) => s.id === savedTab)) {
            setActiveTabId(savedTab);
            setShowDraftTab(false);
          } else if (savedTab === DRAFT_TAB_ID && openOnes.length > 0 && getInspectorPaneState(parentSessionId)?.sidechatShowDraftTab) {
            setActiveTabId(DRAFT_TAB_ID);
            setShowDraftTab(true);
          } else if (openOnes.length > 0) {
            setActiveTabId(openOnes[0]!.id);
            setShowDraftTab(false);
          } else {
            setActiveTabId(DRAFT_TAB_ID);
            setShowDraftTab(true);
          }
        }
        setLoadedSidechatsSessionId(parentSessionId);
      } catch {
        // keep current UI state on transient errors
      } finally {
        setLoadingList(false);
      }
    },
    [hubUrl, parentSessionId],
  );

  // Load sidechats whenever parent session changes or tab becomes active (gated on `active`
  // so hidden kept-alive SideChat never fires background REST chatter on session switches)
  useEffect(() => {
    if (!parentSessionId) {
      setSidechats([]);
      return;
    }
    if (!active) return;
    void loadSidechats({ selectLatestOpen: true });
  }, [parentSessionId, active, loadSidechats]);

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
    if (!active || !activeSidechat?.id) return;
    void loadEventsForSidechat(activeSidechat.id);
    setUnreadIds((prev) => {
      if (!prev.has(activeSidechat.id)) return prev;
      const next = new Set(prev);
      next.delete(activeSidechat.id);
      return next;
    });
  }, [active, activeSidechat?.id, loadEventsForSidechat]);

  // Listen to WebSocket events for sidechat status & turn completion
  useEffect(() => {
    if (!parentSessionId || !active) return;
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
          detail.kind === "tool_call" ||
          detail.kind === "tool_result" ||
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
  const hasPendingOptimisticTurn = Boolean(
    activeSidechat &&
      optimisticUserText &&
      optimisticUserText.sidechatId === activeSidechat.id &&
      !turns.some((t) => t.userEvent?.text === optimisticUserText.text),
  );
  const latestTurnTerminated = Boolean(
    !hasPendingOptimisticTurn &&
      latestTurn &&
      (latestTurn.assistantFinal || latestTurn.error || latestTurn.cancelled),
  );
  const hasLiveStreamingChunks =
    liveSnapshot.liveText.length > 0 || liveSnapshot.liveThinking.length > 0;
  const isActiveSidechatStreaming = Boolean(
    activeSidechat &&
      (hasLiveStreamingChunks ||
        (isSessionTurnActive(activeSidechat.status) && !latestTurnTerminated)),
  );

  // Reset sidechat scroll lock whenever switching parent session or sidechat tab
  useEffect(() => {
    sidechatAtBottomRef.current = true;
    sidechatLockedReadingRef.current = false;
    sidechatLastUserIntentAtRef.current = 0;
    sidechatProgrammaticGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    sidechatSeenTurnsRef.current = 0;
    setShowSidechatScrollBottomBtn(false);
    setSidechatHasNewReply(false);
  }, [parentSessionId, activeTabId]);

  const pinSidechatToBottom = useCallback((behavior: ScrollBehavior = "instant") => {
    const el = streamRef.current;
    sidechatAtBottomRef.current = true;
    sidechatLockedReadingRef.current = false;
    sidechatProgrammaticGuardUntilRef.current =
      Date.now() + (behavior === "smooth" ? 420 : PROGRAMMATIC_SCROLL_GUARD_MS);
    setShowSidechatScrollBottomBtn(false);
    setSidechatHasNewReply(false);
    if (!el) return;
    if (behavior === "smooth" && typeof el.scrollTo === "function") {
      el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
    } else {
      el.scrollTop = el.scrollHeight;
    }
  }, []);

  const handleSidechatUserScrollIntent = useCallback(
    (directionHint?: "up" | "down" | "unknown") => {
      sidechatLastUserIntentAtRef.current = Date.now();
      sidechatProgrammaticGuardUntilRef.current = 0;
      if (directionHint === "up") {
        sidechatLockedReadingRef.current = true;
        sidechatAtBottomRef.current = false;
        return;
      }
      const el = streamRef.current;
      if (!el) return;
      const dist = el.scrollHeight - el.scrollTop - el.clientHeight;
      if (dist >= 40) {
        sidechatLockedReadingRef.current = true;
        sidechatAtBottomRef.current = false;
      }
    },
    [],
  );

  const handleSidechatScroll = useCallback(() => {
    const el = streamRef.current;
    if (!el) return;
    const now = Date.now();
    const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    const guardActive = now < sidechatProgrammaticGuardUntilRef.current;
    const nextState = resolveScrollLockStateOnScroll({
      distanceFromBottom,
      prevUserLockedReading: sidechatLockedReadingRef.current,
      nowMs: now,
      lastUserScrollIntentAtMs: sidechatLastUserIntentAtRef.current,
      prevUserAtBottom: sidechatAtBottomRef.current,
      isProgrammaticScrollGuardActive: guardActive,
    });
    if (guardActive && nextState.userAtBottom && !nextState.userLockedReading && distanceFromBottom > 1) {
      el.scrollTop = el.scrollHeight;
    }
    sidechatAtBottomRef.current = nextState.userAtBottom;
    sidechatLockedReadingRef.current = nextState.userLockedReading;
    if (nextState.userAtBottom && !nextState.userLockedReading) {
      setSidechatHasNewReply(false);
    }
    const canScroll = el.scrollHeight > el.clientHeight + 48;
    setShowSidechatScrollBottomBtn(!nextState.userAtBottom && canScroll);
  }, []);

  // Track unseen replies arriving while user is reading earlier sidechat history
  useEffect(() => {
    if (turns.length > sidechatSeenTurnsRef.current) {
      if (sidechatSeenTurnsRef.current > 0 && (sidechatLockedReadingRef.current || !sidechatAtBottomRef.current)) {
        setSidechatHasNewReply(true);
      }
      sidechatSeenTurnsRef.current = turns.length;
    }
  }, [turns.length]);

  // Respect user scroll lock during streaming; auto-pin only when already pinned at bottom
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || !active) return;
    if (sidechatLockedReadingRef.current || !sidechatAtBottomRef.current) {
      return;
    }
    sidechatProgrammaticGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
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
      textareaRef.current?.focus({ preventScroll: true });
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
      const isUsingComposerInput = overrideQuestion === undefined;
      const snapshotInputText = inputText;
      const snapshotCitations = citations;
      const snapshotCitesExpanded = citesExpanded;
      let targetSid: string | null = null;
      let prevSidechatStatus: SidechatSummary["status"] | null = null;

      setSending(true);
      if (isUsingComposerInput) {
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
        targetSid = sid;
        prevSidechatStatus = targetSidechat.status;
        // Unlock reading lock & pin cleanly to bottom on explicit user send
        pinSidechatToBottom("instant");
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
        if (targetSid) {
          const revertSid = targetSid;
          const revertStatus = prevSidechatStatus ?? "idle";
          setSidechats((prev) =>
            prev.map((s) => (s.id === revertSid ? { ...s, status: revertStatus } : s)),
          );
        }
        if (isUsingComposerInput) {
          setInputText(snapshotInputText);
          setCitations(snapshotCitations);
          setCitesExpanded(snapshotCitesExpanded);
        }
        toast.error(err instanceof Error ? err.message : "旁聊发送失败");
      } finally {
        setSending(false);
      }
    },
    [
      activeSidechat,
      citations,
      citesExpanded,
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
      pinSidechatToBottom,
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
    async (
      nextProvider: string,
      nextModel: string,
      nextEffort?: string,
      targetAdvertisedEfforts?: readonly string[] | null,
    ) => {
      const baseEffort = nextEffort ?? (activeSidechat?.effort || draftEffort || "medium");
      const normP = (p?: string | null) => ((p ?? "").trim() === "claude-code-acp" ? "claude-acp" : (p ?? "").trim());
      const resolvedProvEntry = providerCatalog.find((p) => normP(p.id) === normP(nextProvider));
      const resolvedModelMeta = resolvedProvEntry?.models.find((m) => m.id === nextModel);
      const effectiveAdvertised =
        targetAdvertisedEfforts !== undefined
          ? targetAdvertisedEfforts
          : resolvedModelMeta?.supportedEfforts !== undefined
            ? resolvedModelMeta.supportedEfforts
            : resolvedProvEntry?.availableEfforts;
      const resolvedEffort = reconcileEffortForProvider(
        baseEffort,
        nextProvider,
        effectiveAdvertised,
      );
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
    [activeSidechat, draftEffort, hubUrl, providerCatalog],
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

  const handleEnableCanRunAndRetry = useCallback(
    async (promptText?: string) => {
      if (parentIsReadOnly || togglingCanRun || sending || isActiveSidechatStreaming) return;
      if (!activeSidechat) {
        setDraftCanRun(true);
        if (promptText) {
          void sendQuestion(promptText);
        }
        return;
      }
      setTogglingCanRun(true);
      try {
        if (!activeSidechat.canRun) {
          setSidechats((prev) =>
            prev.map((s) => (s.id === activeSidechat.id ? { ...s, canRun: true } : s)),
          );
          const res = await updateSidechat(hubUrl, activeSidechat.id, { canRun: true });
          setSidechats((prev) =>
            prev.map((s) => (s.id === activeSidechat.id ? res.sidechat : s)),
          );
          toast.success("已开启旁聊命令执行 (L1 上限)");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "开启允许执行失败");
        void loadSidechats();
        return;
      } finally {
        setTogglingCanRun(false);
      }
      if (promptText) {
        await sendQuestion(promptText);
      }
    },
    [
      activeSidechat,
      hubUrl,
      isActiveSidechatStreaming,
      loadSidechats,
      parentIsReadOnly,
      sendQuestion,
      sending,
      togglingCanRun,
    ],
  );

  const validTurns = useMemo(() => getValidSidechatTurns(turns), [turns]);
  const hasAssistantResponse = validTurns.length > 0;

  const handleBringBackSingle = useCallback(
    (assistantText: string) => {
      if (!parentSessionId) return;
      const formatted = formatSidechatSingleReplyBringBackText(
        assistantText,
        activeSidechat?.title,
      );
      if (!formatted) return;
      dispatchInsertComposerRef({
        text: formatted,
        sessionId: parentSessionId,
        mode: "append",
      });
      setBringBackMenuOpen(false);
      toast.success("已填入主对话输入框（未自动发送）");
    },
    [activeSidechat?.title, parentSessionId],
  );

  const handleBringBackLatest = useCallback(() => {
    if (!activeSidechat || !parentSessionId || isActiveSidechatStreaming || validTurns.length === 0) {
      return;
    }
    const latestValid = validTurns[validTurns.length - 1]!;
    const latestText = latestValid.assistantFinal?.finalText ?? "";
    handleBringBackSingle(latestText);
  }, [activeSidechat, handleBringBackSingle, isActiveSidechatStreaming, parentSessionId, validTurns]);

  const handleBringBackAllValid = useCallback(() => {
    if (!activeSidechat || !parentSessionId || isActiveSidechatStreaming || validTurns.length === 0) {
      return;
    }
    const transcript = formatSidechatBringBackText(validTurns, activeSidechat.title);
    if (!transcript) return;
    dispatchInsertComposerRef({
      text: transcript,
      sessionId: parentSessionId,
      mode: "append",
    });
    setBringBackMenuOpen(false);
    toast.success("已填入主对话输入框（未自动发送）");
  }, [activeSidechat, isActiveSidechatStreaming, parentSessionId, validTurns]);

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
      if (shouldTriggerComposerSend(e, sendShortcut)) {
        e.preventDefault();
        if (!sending && !isActiveSidechatStreaming) {
          void sendQuestion();
        }
      }
    },
    [imeGuard, isActiveSidechatStreaming, sendQuestion, sendShortcut, sending],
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

  useEffect(() => {
    if (modelPopoverOpen) {
      setSidechatProviderTab(currentProvider);
      setSidechatPendingEffortByProvider({});
      refreshProviderCatalog();
    }
  }, [modelPopoverOpen, currentProvider, refreshProviderCatalog]);

  const normSidechatProv = (p?: string | null) => {
    const t = (p ?? "").trim();
    return t === "claude-code-acp" ? "claude-acp" : t;
  };

  const currentModelLabel = useMemo(() => {
    const provMatch = availableProviders.find(
      (p) => normSidechatProv(p.id) === normSidechatProv(currentProvider),
    );
    const found =
      provMatch?.models.find((m) => m.id === currentModel) ??
      availableProviders.flatMap((p) => p.models).find((m) => m.id === currentModel);
    return found?.label?.trim() || currentModel || "默认模型";
  }, [availableProviders, currentProvider, currentModel]);

  const activeSidechatProviderEntry = useMemo(() => {
    return (
      availableProviders.find(
        (p) => normSidechatProv(p.id) === normSidechatProv(sidechatProviderTab),
      ) ??
      availableProviders.find(
        (p) => normSidechatProv(p.id) === normSidechatProv(currentProvider),
      ) ??
      availableProviders[0] ??
      null
    );
  }, [availableProviders, sidechatProviderTab, currentProvider]);

  const activeSidechatTabProviderId = activeSidechatProviderEntry?.id ?? currentProvider;
  const isSidechatCrossProviderTab =
    normSidechatProv(activeSidechatTabProviderId) !== normSidechatProv(currentProvider);

  const activeSidechatModelMeta = useMemo(() => {
    const provMatch = availableProviders.find(
      (p) => normSidechatProv(p.id) === normSidechatProv(currentProvider),
    );
    return provMatch?.models.find((m) => m.id === currentModel);
  }, [availableProviders, currentProvider, currentModel]);

  const activeSidechatEffortState = useMemo(() => {
    if (!isSidechatCrossProviderTab) {
      return resolveModelEffortState({
        provider: currentProvider,
        currentEffort,
        modelSupportedEfforts: activeSidechatModelMeta?.supportedEfforts,
        modelSupportsEffort: activeSidechatModelMeta?.supportsEffort,
        providerAvailableEfforts: activeSidechatProviderEntry?.availableEfforts,
        providerSupportsEffort: activeSidechatProviderEntry?.supportsEffort,
        includeCurrentEffort: false,
      });
    }
    const allModelsUnsupported =
      Boolean(activeSidechatProviderEntry?.models.length) &&
      activeSidechatProviderEntry!.models.every(
        (m) =>
          m.supportsEffort === false ||
          (Array.isArray(m.supportedEfforts) && m.supportedEfforts.length === 0),
      );
    return resolveModelEffortState({
      provider: activeSidechatTabProviderId,
      currentEffort: sidechatPendingEffortByProvider[activeSidechatTabProviderId] ?? null,
      providerAvailableEfforts: activeSidechatProviderEntry?.availableEfforts,
      providerSupportsEffort:
        activeSidechatProviderEntry?.supportsEffort !== undefined
          ? activeSidechatProviderEntry.supportsEffort
          : allModelsUnsupported
            ? false
            : undefined,
      includeCurrentEffort: false,
    });
  }, [
    isSidechatCrossProviderTab,
    currentProvider,
    currentEffort,
    activeSidechatModelMeta?.supportedEfforts,
    activeSidechatModelMeta?.supportsEffort,
    activeSidechatProviderEntry,
    activeSidechatTabProviderId,
    sidechatPendingEffortByProvider,
  ]);

  const displayedSidechatEffort = useMemo(() => {
    if (!activeSidechatEffortState.supportsEffort || activeSidechatEffortState.choices.length === 0) {
      return currentEffort;
    }
    return reconcileEffortForProvider(
      currentEffort,
      currentProvider,
      activeSidechatEffortState.choices,
    );
  }, [
    activeSidechatEffortState.supportsEffort,
    activeSidechatEffortState.choices,
    currentEffort,
    currentProvider,
  ]);

  const sidechatActiveEffortValue = useMemo(() => {
    if (!isSidechatCrossProviderTab) return displayedSidechatEffort;
    return (
      sidechatPendingEffortByProvider[activeSidechatTabProviderId] ??
      reconcileEffortForProvider(
        displayedSidechatEffort,
        activeSidechatTabProviderId,
        activeSidechatEffortState.supportsEffort ? activeSidechatEffortState.choices : [],
      )
    );
  }, [
    isSidechatCrossProviderTab,
    displayedSidechatEffort,
    sidechatPendingEffortByProvider,
    activeSidechatTabProviderId,
    activeSidechatEffortState.supportsEffort,
    activeSidechatEffortState.choices,
  ]);

  const sidechatEffortChoices = useMemo(
    () =>
      activeSidechatEffortState.choices.map((id) => ({
        id,
        label: EFFORT_LABELS[id] ?? id,
      })),
    [activeSidechatEffortState.choices],
  );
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
              const isGenerating = isSelected
                ? isActiveSidechatStreaming
                : isSessionTurnActive(sc.status);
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
            <span className="sidechat-meta-pill" title={`独立模型：${currentModelLabel} (${currentModel})（主会话为 ${session.model}）`}>
              <Sparkles size={10} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>跨模型 · {currentModelLabel}</span>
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
      <div className="sidechat-stream-wrap">
        <div
          ref={streamRef}
          className="sidechat-stream"
          data-testid="sidechat-stream"
          onScroll={handleSidechatScroll}
          onWheel={(e) => {
            handleSidechatUserScrollIntent(e.deltaY < 0 ? "up" : e.deltaY > 0 ? "down" : "unknown");
          }}
          onTouchMove={() => handleSidechatUserScrollIntent("unknown")}
          onPointerDown={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            if (e.clientX >= rect.right - 20) {
              sidechatScrollbarDraggingRef.current = true;
              handleSidechatUserScrollIntent("unknown");
            }
          }}
          onPointerMove={() => {
            if (sidechatScrollbarDraggingRef.current) {
              handleSidechatUserScrollIntent("unknown");
            }
          }}
          onPointerUp={() => {
            sidechatScrollbarDraggingRef.current = false;
          }}
          onPointerCancel={() => {
            sidechatScrollbarDraggingRef.current = false;
          }}
          onKeyDown={(e) => {
            if (e.key === "PageUp" || e.key === "ArrowUp" || e.key === "Home") {
              handleSidechatUserScrollIntent("up");
            } else if (e.key === "PageDown" || e.key === "ArrowDown" || e.key === "End" || e.key === " ") {
              handleSidechatUserScrollIntent("down");
            }
          }}
        >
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
            {turns.map((turn, idx) => (
              <SidechatTurnItem
                key={turn.turnIndex}
                turn={turn}
                theme={theme}
                canRun={currentCanRun}
                parentIsReadOnly={parentIsReadOnly}
                isStreaming={isActiveSidechatStreaming && idx === turns.length - 1}
                busyAction={sending || togglingCanRun || isActiveSidechatStreaming}
                onEnableCanRun={() => void handleEnableCanRunAndRetry()}
                onEnableCanRunAndRetry={(promptText) => void handleEnableCanRunAndRetry(promptText)}
                onBringBackSingle={handleBringBackSingle}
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

        {showSidechatScrollBottomBtn && (() => {
          const pillState = resolveScrollBottomPillState({
            isStreaming: isActiveSidechatStreaming,
            hasUnseenNewContent: sidechatHasNewReply,
          });
          return (
            <div className="sidechat-scroll-bottom-float" data-testid="sidechat-scroll-bottom-wrap">
              <button
                type="button"
                data-testid="sidechat-scroll-bottom-btn"
                data-pill-mode={pillState.mode}
                className="sidechat-scroll-bottom-btn"
                onClick={() => pinSidechatToBottom("smooth")}
              >
                {pillState.showPulseDot && (
                  <span className="sidechat-pulse-dot" aria-hidden="true" />
                )}
                <ArrowDown size={11.5} />
                <span>{pillState.label}</span>
              </button>
            </div>
          );
        })()}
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
                {validTurns.length >= 2 ? (
                  <div className="sidechat-bring-back-split">
                    <button
                      type="button"
                      data-testid="sidechat-bring-back-btn"
                      className="sidechat-bring-back-btn sidechat-bring-back-btn--split-main"
                      disabled={isActiveSidechatStreaming}
                      title={
                        isActiveSidechatStreaming
                          ? "生成完成后可将当前旁聊结论带回主对话输入框"
                          : "仅针对当前旁聊标签：将最新一条有效结论填入主对话输入框（不会自动发送）"
                      }
                      onClick={handleBringBackLatest}
                    >
                      <ArrowDownLeft size={12} />
                      <span>带回最新结论</span>
                    </button>
                    <Popover.Root open={bringBackMenuOpen} onOpenChange={setBringBackMenuOpen}>
                      <Popover.Trigger asChild>
                        <button
                          type="button"
                          data-testid="sidechat-bring-back-menu-btn"
                          className="sidechat-bring-back-chevron"
                          disabled={isActiveSidechatStreaming}
                          aria-label="更多带回选项"
                          title="选择带回最新结论或本标签全部有效问答"
                        >
                          <ChevronDown size={11} />
                        </button>
                      </Popover.Trigger>
                      <Popover.Portal>
                        <Popover.Content
                          data-testid="sidechat-bring-back-menu"
                          className="sidechat-popover sidechat-bring-back-popover"
                          align="start"
                          side="top"
                          sideOffset={6}
                        >
                          <button
                            type="button"
                            data-testid="sidechat-bring-back-latest-option"
                            className="sidechat-bring-back-option"
                            onClick={handleBringBackLatest}
                          >
                            <span className="sidechat-bring-back-option-title">仅带回最新结论</span>
                            <span className="sidechat-bring-back-option-desc">
                              仅填入当前标签最新一条有效助手回复
                            </span>
                          </button>
                          <button
                            type="button"
                            data-testid="sidechat-bring-back-all-option"
                            className="sidechat-bring-back-option"
                            onClick={handleBringBackAllValid}
                          >
                            <span className="sidechat-bring-back-option-title">带回本标签全部有效问答</span>
                            <span className="sidechat-bring-back-option-desc">
                              共 {validTurns.length} 轮有效对话，自动跳过失败/空轮次
                            </span>
                          </button>
                        </Popover.Content>
                      </Popover.Portal>
                    </Popover.Root>
                  </div>
                ) : (
                  <button
                    type="button"
                    data-testid="sidechat-bring-back-btn"
                    className="sidechat-bring-back-btn"
                    disabled={isActiveSidechatStreaming}
                    title={
                      isActiveSidechatStreaming
                        ? "生成完成后可将当前旁聊结论带回主对话输入框"
                        : "仅针对当前旁聊标签：将最新有效结论填入主对话输入框（不会自动发送）"
                    }
                    onClick={handleBringBackLatest}
                  >
                    <ArrowDownLeft size={12} />
                    <span>带回主对话</span>
                  </button>
                )}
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
            data-send-shortcut={sendShortcut}
            className="sidechat-textarea"
            rows={1}
            placeholder={`在旁聊中提问…（${sendShortcutLabels.hintText}）`}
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
                  data-provider={currentProvider}
                  data-model={currentModel}
                  className="sidechat-model-picker-btn"
                  aria-label={
                    activeSidechatEffortState.supportsEffort
                      ? `独立切换旁聊模型 (${formatProviderShortBadge(currentProvider)} · ${currentModelLabel} · ${displayedSidechatEffort})`
                      : `独立切换旁聊模型 (${formatProviderShortBadge(currentProvider)} · ${currentModelLabel})`
                  }
                >
                  <Cpu size={12} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
                  {currentProvider && (
                    <>
                      <span className="sidechat-model-picker-provider">
                        {formatProviderShortBadge(currentProvider)}
                      </span>
                      <span className="sidechat-model-picker-sep" aria-hidden="true">·</span>
                    </>
                  )}
                  <span className="sidechat-model-picker-label">
                    {currentModelLabel}
                  </span>
                  <ChevronDown size={11.5} style={{ flexShrink: 0, opacity: 0.72 }} />
                </button>
              </Popover.Trigger>
              <Popover.Portal>
                <Popover.Content
                  data-testid="sidechat-model-popover"
                  className="sidechat-popover sidechat-model-popover"
                  align="start"
                  side="top"
                  sideOffset={8}
                  collisionPadding={12}
                  onOpenAutoFocus={(e) => e.preventDefault()}
                >
                  {/* Zone 1: Pinned Header */}
                  <div className="sidechat-model-popover-header">
                    <div className="sidechat-model-popover-title">
                      独立选择旁聊模型（不影响主会话）
                    </div>
                    {availableProviders.length > 1 && (
                      <div
                        className="sidechat-provider-tab-bar"
                        data-testid="sidechat-provider-tabs"
                        role="tablist"
                        aria-label="旁聊 Provider"
                      >
                        {availableProviders.map((prov) => {
                          const isTabActive =
                            normSidechatProv(prov.id) ===
                            normSidechatProv(activeSidechatTabProviderId);
                          const isCurrentProv =
                            normSidechatProv(prov.id) === normSidechatProv(currentProvider);
                          return (
                            <button
                              key={prov.id}
                              type="button"
                              role="tab"
                              aria-selected={isTabActive}
                              data-testid={`sidechat-provider-tab-${prov.id}`}
                              data-active={isTabActive ? "true" : "false"}
                              className="sidechat-provider-tab-pill"
                              onClick={() => setSidechatProviderTab(prov.id)}
                            >
                              {isCurrentProv && (
                                <span className="sidechat-provider-tab-dot" aria-hidden="true" />
                              )}
                              <span>{formatProviderShortBadge(prov.id)}</span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>

                  {/* Zone 2: Dedicated Scrollable Model List */}
                  <div
                    className="sidechat-model-popover-list"
                    data-testid="sidechat-model-list"
                    role="listbox"
                    aria-label="旁聊可用模型"
                  >
                    {(activeSidechatProviderEntry ? [activeSidechatProviderEntry] : availableProviders).map((prov) => (
                      <div key={prov.id} className="sidechat-model-group">
                        {availableProviders.length <= 1 && (
                          <div className="sidechat-model-group-label">{prov.label}</div>
                        )}
                        {prov.models.map((m) => {
                          const isPicked =
                            normSidechatProv(currentProvider) === normSidechatProv(prov.id) &&
                            currentModel === m.id;
                          const ctxBadge = formatContextWindowBadge(m.contextWindowTokens);
                          const showSubId = shouldShowModelIdSubtitle(m.id, m.label);
                          const isCrossProv =
                            normSidechatProv(prov.id) !== normSidechatProv(currentProvider);
                          return (
                            <button
                              key={`${prov.id}:${m.id}`}
                              type="button"
                              role="option"
                              aria-selected={isPicked}
                              data-testid={`sidechat-model-option-${prov.id}:${m.id}`}
                              data-model-id={m.id}
                              data-selected={isPicked ? "true" : "false"}
                              className="sidechat-model-option"
                              onClick={() =>
                                void handleSwitchSidechatModel(
                                  prov.id,
                                  m.id,
                                  isCrossProv
                                    ? sidechatPendingEffortByProvider[prov.id]
                                    : currentEffort,
                                  m.supportedEfforts !== undefined
                                    ? m.supportedEfforts
                                    : prov.availableEfforts,
                                )
                              }
                            >
                              <span className="sidechat-model-option-main">
                                <span className="sidechat-model-option-label">{m.label}</span>
                                {showSubId && (
                                  <span className="sidechat-model-option-id mono">{m.id}</span>
                                )}
                              </span>
                              <span className="sidechat-model-option-meta">
                                {ctxBadge && (
                                  <span className="sidechat-model-ctx-badge">{ctxBadge}</span>
                                )}
                                {isPicked && (
                                  <Check
                                    size={12.5}
                                    color="var(--accent-primary)"
                                    style={{ flexShrink: 0 }}
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>

                  {/* Zone 3: Pinned Bottom Footer (Dynamic Non-Wrapping Effort Segmented Bar) */}
                  <div className="sidechat-model-popover-footer">
                    <div className="sidechat-effort-head">
                      <span>推理强度 (Effort)</span>
                      {isSidechatCrossProviderTab && activeSidechatEffortState.supportsEffort && (
                        <span className="sidechat-effort-target-tag">
                          {formatProviderShortBadge(activeSidechatTabProviderId)} · 选模型后生效
                        </span>
                      )}
                    </div>
                    {activeSidechatEffortState.supportsEffort && sidechatEffortChoices.length > 0 ? (
                      <div
                        className="sidechat-effort-bar"
                        data-testid="sidechat-effort-bar"
                        role="radiogroup"
                        aria-label="旁聊推理强度"
                      >
                        {sidechatEffortChoices.map((eff) => {
                          const isEffActive = sidechatActiveEffortValue === eff.id;
                          return (
                            <button
                              key={eff.id}
                              type="button"
                              role="radio"
                              aria-checked={isEffActive}
                              data-testid={`sidechat-effort-${eff.id}`}
                              data-active={isEffActive ? "true" : "false"}
                              className="sidechat-effort-btn"
                              onClick={() => {
                                if (isSidechatCrossProviderTab) {
                                  setSidechatPendingEffortByProvider((prev) => ({
                                    ...prev,
                                    [activeSidechatTabProviderId]: eff.id,
                                  }));
                                } else {
                                  void handleSwitchSidechatModel(
                                    currentProvider,
                                    currentModel,
                                    eff.id,
                                  );
                                }
                              }}
                            >
                              {eff.label}
                            </button>
                          );
                        })}
                      </div>
                    ) : (
                      <div
                        className="sidechat-effort-unsupported"
                        data-testid="sidechat-effort-unsupported"
                      >
                        {activeSidechatEffortState.unsupportedReason === "model"
                          ? "当前模型不支持调节推理深度"
                          : "该 CLI 暂不支持调节推理深度"}
                      </div>
                    )}
                  </div>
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
