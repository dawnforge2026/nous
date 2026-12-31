import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
} from "react";
import * as Dialog from "@radix-ui/react-dialog";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  ArrowDown,
  ArrowDownLeft,
  ArrowUp,
  BookmarkPlus,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  GitFork,
  History,
  Loader2,
  MessagesSquare,
  Mic,
  MicOff,
  Paperclip,
  Plus,
  Quote,
  RefreshCw,
  RotateCcw,
  Shield,
  Sparkles,
  Square,
  Trash2,
  X,
  Zap,
} from "lucide-react";
import "../../styles/sidechat-v2.css";
import {
  createSidechat,
  deleteSidechat,
  fetchSessionEvents,
  fetchSidechats,
  forkSession,
  hubFetch,
  inferClientUploadMimeType,
  isAbortError,
  SESSION_PERMISSION_MODE_RANK,
  updateSidechat,
  uploadArtifact,
  type ApprovalDecision,
  type BotSummary,
  type DurableEventRecord,
  type NodeSummary,
  type SessionPermissionMode,
  type SessionSummary,
  type SidechatSummary,
  type UploadArtifactProgress,
  type UploadedArtifactRef,
} from "../../lib/api.js";
import {
  buildConversationTimeline,
  extractQuickReplyOptions,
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
import { copyTextToClipboard } from "../../lib/platform.js";
import {
  applySlashTemplateInsertion,
  detectActiveSlashTemplateRange,
  dispatchOpenTemplateManager,
  mergeTemplateVariables,
  type PromptTemplateRecord,
} from "../../lib/prompt-templates.js";
import { isSessionTurnActive } from "../../lib/rollback-ux.js";
import { isTauriDesktop } from "../../lib/tauri-bridge.js";
import { getInspectorPaneState, patchInspectorPaneState } from "../../lib/ui-prefs.js";
import { ArtifactGallery } from "../conversation/ArtifactGallery.js";
import {
  applyMentionInsertion,
  buildComposerMentionItems,
  detectActiveMentionQuery,
  dispatchInsertComposerRef,
  filterMentionItems,
  formatContextWindowBadge,
  shouldShowModelIdSubtitle,
  type ComposerMentionItem,
} from "../conversation/ConversationComposer.js";
import {
  IMAGE_EXT_RE,
  isImageAttachment,
  revokeAttachmentPreviewUrl,
  type PendingAttachment,
} from "../conversation/helpers.js";
import {
  buildSlashPickerEntries,
  PromptTemplatePicker,
  TemplateVariablesDialog,
  usePromptTemplates,
  type SlashPickerEntry,
} from "../conversation/PromptTemplatePicker.js";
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
import {
  computePrependRestoredScrollTop,
  EMPTY_SESSION_EVENT_PAGE_STATE,
  getEarliestEventSeq,
  getLatestEventSeq,
  mergeHydratedDurableEvents,
  mergePrependedSessionPage,
  mergeSessionTailPage,
  shouldAutoLoadEarlierOnScroll,
  SIDECHAT_INITIAL_TURNS_LIMIT,
  SIDECHAT_MAX_EVENTS_PER_PAGE,
  SIDECHAT_PAGE_TURNS_LIMIT,
  type SessionEventPageState,
} from "../conversation/session-event-pagination.js";
import {
  AcpExtensionChipList,
  ProviderFailoverBanner,
  ThinkingBlock,
  ToolTimelineGroup,
} from "../conversation/ToolTimelineGroup.js";
import { TurnUserMessageBlock } from "../conversation/TurnBlock.js";
import {
  resolveTurnRenderDiagnostics,
  TurnCancelledNotice,
  TurnEmptyDiagnosticCard,
  TurnErrorBanner,
  TurnPolicyInlineNotice,
  TurnPreservedPartialCard,
} from "../conversation/TurnDiagnosticsPrimitives.js";
import {
  getVoiceDictationErrorMessage,
  insertVoiceTextAtCursor,
  useVoiceDictation,
} from "../conversation/useVoiceDictation.js";
import { DecisionCard } from "../DecisionCard.js";
import { StructuredApprovalCard } from "../conversation/StructuredApprovalCard.js";
import { MarkdownRenderer } from "../MarkdownRenderer.js";
import {
  buildQuickCapturePrefillFromChatMessage,
  QuickKnowledgeCaptureModal,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import { ProviderBrandIcon } from "../ui/ProviderBrandIcon.js";
import {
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
const MAX_SIDECHAT_TAB_DRAFTS = 64;
const sidechatTabDraftStore = new Map<string, string>();

export const SIDECHAT_TEXTAREA_MIN_HEIGHT_PX = 36;
export const SIDECHAT_TEXTAREA_MAX_HEIGHT_PX = 140;

/**
 * Computes the compact target pixel height for the SideChat `<textarea>`.
 * Short-circuits empty values to `SIDECHAT_TEXTAREA_MIN_HEIGHT_PX` (36px) so
 * multi-line wrapped placeholders in narrow/collapsed drawers never inflate the box.
 */
export function computeSidechatTextareaHeight(scrollHeight: number, value?: string): number {
  if (value !== undefined && value.length === 0) {
    return SIDECHAT_TEXTAREA_MIN_HEIGHT_PX;
  }
  const safeScrollHeight = Number.isFinite(scrollHeight) ? scrollHeight : 0;
  return Math.min(
    SIDECHAT_TEXTAREA_MAX_HEIGHT_PX,
    Math.max(SIDECHAT_TEXTAREA_MIN_HEIGHT_PX, Math.ceil(safeScrollHeight)),
  );
}

/**
 * Measures and applies SideChat `<textarea>` height while locking its parent container's
 * min-height during reflow (mirroring Main Composer's `syncComposerTextareaHeight`).
 */
export function syncSidechatTextareaHeight(
  el: Pick<HTMLTextAreaElement, "value" | "scrollHeight" | "style" | "parentElement">,
): number {
  if (el.value.length === 0) {
    const target = `${SIDECHAT_TEXTAREA_MIN_HEIGHT_PX}px`;
    if (el.style.height !== target) {
      el.style.height = target;
    }
    return SIDECHAT_TEXTAREA_MIN_HEIGHT_PX;
  }

  const parent = el.parentElement;
  const lockedParentHeight = parent
    ? (typeof parent.getBoundingClientRect === "function"
        ? parent.getBoundingClientRect().height
        : 0) ||
      parent.offsetHeight ||
      0
    : 0;
  const prevParentMinHeight = parent ? parent.style.minHeight : "";

  try {
    if (parent && lockedParentHeight > 0) {
      parent.style.minHeight = `${lockedParentHeight}px`;
    }
    el.style.height = "auto";
    const nextHeight = computeSidechatTextareaHeight(el.scrollHeight, el.value);
    el.style.height = `${nextHeight}px`;
    return nextHeight;
  } finally {
    if (parent && lockedParentHeight > 0) {
      parent.style.minHeight = prevParentMinHeight;
    }
  }
}

function makeSidechatDraftKey(parentSessionId: string | null | undefined, tabId: string): string {
  return `${parentSessionId?.trim() || "__none__"}::${tabId || DRAFT_TAB_ID}`;
}

export function getSidechatTabDraft(
  parentSessionId: string | null | undefined,
  tabId: string,
): string {
  if (!parentSessionId) return "";
  return sidechatTabDraftStore.get(makeSidechatDraftKey(parentSessionId, tabId)) ?? "";
}

export function setSidechatTabDraft(
  parentSessionId: string | null | undefined,
  tabId: string,
  text: string,
): void {
  if (!parentSessionId) return;
  const key = makeSidechatDraftKey(parentSessionId, tabId);
  if (!text) {
    sidechatTabDraftStore.delete(key);
    return;
  }
  if (sidechatTabDraftStore.has(key)) {
    sidechatTabDraftStore.delete(key);
  }
  sidechatTabDraftStore.set(key, text);
  while (sidechatTabDraftStore.size > MAX_SIDECHAT_TAB_DRAFTS) {
    const oldest = sidechatTabDraftStore.keys().next().value;
    if (oldest === undefined) break;
    sidechatTabDraftStore.delete(oldest);
  }
}

export function clearSidechatTabDraft(
  parentSessionId: string | null | undefined,
  tabId: string,
): void {
  if (!parentSessionId) return;
  sidechatTabDraftStore.delete(makeSidechatDraftKey(parentSessionId, tabId));
}

export function clearAllSidechatTabDrafts(): void {
  sidechatTabDraftStore.clear();
}

export interface SidechatTurnItemProps {
  turn: ConversationTurn;
  hubUrl?: string;
  sessionId?: string;
  theme: "light" | "dark";
  canRun?: boolean;
  parentIsReadOnly?: boolean;
  isStreaming?: boolean;
  busyAction?: boolean;
  busyDecisionId?: string | null;
  onResolveApproval?: (approvalId: string, decision: ApprovalDecision) => void;
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) => void;
  onDismissDecision?: (decisionId: string) => void;
  onEnableCanRun?: () => void;
  onEnableCanRunAndRetry?: (promptText: string) => void;
  onBringBackSingle?: (assistantText: string) => void;
  onOpenFile?: (filePath: string) => void;
  onOpenWebPreview?: (url: string) => void;
  linkContext?: ActiveLinkContext;
}

export function SidechatTurnItem({
  turn,
  hubUrl,
  sessionId,
  theme,
  canRun = false,
  parentIsReadOnly = false,
  isStreaming = false,
  busyAction = false,
  busyDecisionId = null,
  onResolveApproval,
  onAnswerDecision,
  onDismissDecision,
  onEnableCanRun,
  onEnableCanRunAndRetry,
  onBringBackSingle,
  onOpenFile,
  onOpenWebPreview,
  linkContext,
}: SidechatTurnItemProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const rawUserText = turn.userEvent?.text ?? "";
  const userArtifacts = turn.userEvent?.artifacts ?? [];
  const parsedUser = useMemo(() => splitStoredUserCitations(rawUserText), [rawUserText]);

  const extractedFinal = useMemo(
    () => (turn.assistantFinal ? extractQuickReplyOptions(turn.assistantFinal.finalText) : null),
    [turn.assistantFinal],
  );
  const finalText = extractedFinal?.cleanedMarkdown ?? "";
  const hasSettledFinalText = finalText.trim().length > 0;
  const {
    policyRejections,
    hasSettledFinalArtifacts,
    isEmptySettledFinal,
    emptyDiagnosticKind,
    preservedPartialText,
    hasL0Denial,
  } = resolveTurnRenderDiagnostics(turn, {
    isStreaming,
    hasSettledFinalText,
  });
  const canOfferEnableCanRun = Boolean(hasL0Denial && !parentIsReadOnly && !canRun);

  const handleCopyText = useCallback(async (key: string, text: string) => {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      toast.success("已复制");
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } else {
      toast.error("复制失败");
    }
  }, []);

  const hasAssistantSection = Boolean(
    turn.tools.length > 0 ||
      (turn.approvals?.length ?? 0) > 0 ||
      (turn.decisions?.length ?? 0) > 0 ||
      (turn.subagents?.length ?? 0) > 0 ||
      (turn.failovers?.length ?? 0) > 0 ||
      (turn.acpExtensions?.length ?? 0) > 0 ||
      turn.assistantFinal ||
      turn.error ||
      turn.cancelled ||
      turn.thinkingText,
  );

  const partialCopyKey = `sidechat_partial_${turn.turnIndex}`;
  const finalCopyKey = `sidechat_final_${turn.turnIndex}`;

  return (
    <div data-turn-index={turn.turnIndex} className="nous-turn-block">
      {(rawUserText || userArtifacts.length > 0) && (
        <TurnUserMessageBlock
          rawText={rawUserText}
          displayText={parsedUser.question}
          citations={parsedUser.citations}
          artifacts={userArtifacts}
          turnIndex={turn.turnIndex}
          createdAt={turn.userEvent?.createdAt ?? 0}
          eventId={turn.userEvent?.eventId ?? `sidechat_u_${turn.turnIndex}`}
          hubUrl={hubUrl}
          theme={theme}
          copyKey={`sidechat_u_${turn.turnIndex}`}
          copiedKey={copiedKey}
          onCopyText={handleCopyText}
          onOpenFile={onOpenFile}
          onOpenWebPreview={onOpenWebPreview}
          linkContext={linkContext}
        />
      )}

      {hasAssistantSection && (
        <div
          className="nous-assistant-turn-shell"
          data-testid="assistant-turn-shell"
          data-streaming={isStreaming ? "true" : "false"}
        >
          {turn.thinkingText && turn.thinkingText.trim().length > 0 && (
            <ThinkingBlock
              text={turn.thinkingText}
              durationMs={turn.thinkingDurationMs}
              live={false}
            />
          )}

          {turn.failovers && turn.failovers.length > 0 && (
            <ProviderFailoverBanner items={turn.failovers} />
          )}
          {turn.acpExtensions && turn.acpExtensions.length > 0 && (
            <AcpExtensionChipList items={turn.acpExtensions} />
          )}

          <ToolTimelineGroup
            tools={turn.tools}
            explicitLanes={turn.subagents}
            hubUrl={hubUrl}
            theme={theme}
            summaryTestId={`sidechat-tool-pill-${turn.turnIndex}`}
          />

          {/* Inline SideChat Approval Cards */}
          {turn.approvals && turn.approvals.length > 0 && (
            <div
              data-testid={`sidechat-turn-approvals-${turn.turnIndex}`}
              style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}
            >
              {turn.approvals.map((appr) => (
                <StructuredApprovalCard
                  key={appr.approvalId}
                  approval={appr}
                  isCancelled={Boolean(
                    appr.cancelled ||
                      appr.resolvedDecision === "cancelled" ||
                      turn.cancelled,
                  )}
                  onResolve={(id, decision) => {
                    onResolveApproval?.(id, decision);
                  }}
                />
              ))}
            </div>
          )}

          {/* Inline SideChat Decision Cards */}
          {turn.decisions && turn.decisions.length > 0 && (
            <div
              data-testid={`sidechat-turn-decisions-${turn.turnIndex}`}
              style={{ display: "flex", flexDirection: "column", gap: 8, marginTop: 6 }}
            >
              {turn.decisions.map((dec) => (
                <DecisionCard
                  key={dec.decisionId}
                  theme={theme}
                  busy={busyDecisionId === dec.decisionId}
                  decision={{
                    id: dec.decisionId,
                    sessionId: sessionId ?? "",
                    title: dec.title,
                    contextMd: dec.contextMd,
                    question: dec.question,
                    options: dec.options,
                    multiSelect: dec.multiSelect,
                    allowCustomText: dec.allowCustomText,
                    status: dec.status,
                    selectedOptionIds: dec.selectedOptionIds,
                    selectedLabels: dec.selectedLabels,
                    customText: dec.customText,
                    answeredBy: dec.answeredBy,
                    createdAt: dec.createdAt,
                    answeredAt: dec.answeredAt,
                  }}
                  onAnswer={(id, payload) => onAnswerDecision?.(id, payload)}
                  onDismiss={(id) => onDismissDecision?.(id)}
                />
              ))}
            </div>
          )}

          {/* Non-empty reply with policy rejections: unified inline warning shared with main stage */}
          {hasSettledFinalText && policyRejections.length > 0 && (
            <TurnPolicyInlineNotice
              policyRejections={policyRejections}
              noticeTestId="sidechat-policy-inline-notice"
              itemTestId="sidechat-policy-rejection-item"
              actions={
                canOfferEnableCanRun && onEnableCanRun ? (
                  <div className="nous-turn-diagnostic-actions">
                    <button
                      type="button"
                      data-testid="sidechat-enable-can-run-btn"
                      className="ui-btn ui-btn-xs"
                      disabled={busyAction}
                      onClick={onEnableCanRun}
                    >
                      <Shield size={11} />
                      <span>开启「L1 自动」</span>
                    </button>
                  </div>
                ) : undefined
              }
            />
          )}

          {hasSettledFinalText && (
            <>
              <div className="nous-assistant-body">
                <MarkdownRenderer
                  content={finalText}
                  eventId={`sidechat_turn_${turn.turnIndex}`}
                  theme={theme}
                  onFileClick={onOpenFile}
                  onWebPreviewClick={onOpenWebPreview}
                  linkContext={linkContext}
                />
              </div>
              {!isStreaming && (
                <div className="nous-turn-footer-row" data-testid="sidechat-turn-footer">
                  {onBringBackSingle && (
                    <button
                      type="button"
                      data-testid={`sidechat-bring-back-turn-${turn.turnIndex}`}
                      className="ui-btn ui-btn-ghost ui-btn-xs"
                      title="仅将此条旁聊结论填入主对话输入框（不会自动发送）"
                      onClick={() => onBringBackSingle(finalText)}
                    >
                      <ArrowDownLeft size={12} />
                      <span>带回此条</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid={`sidechat-copy-turn-${turn.turnIndex}`}
                    className="ui-btn ui-btn-ghost ui-btn-xs"
                    title="复制此条回复"
                    onClick={() => void handleCopyText(finalCopyKey, finalText)}
                  >
                    {copiedKey === finalCopyKey ? <Check size={12} /> : <Copy size={12} />}
                    <span>{copiedKey === finalCopyKey ? "已复制" : "复制"}</span>
                  </button>
                </div>
              )}
            </>
          )}

          {hasSettledFinalArtifacts && turn.assistantFinal?.artifacts && (
            <ArtifactGallery
              artifacts={turn.assistantFinal.artifacts}
              hubUrl={hubUrl}
              align="start"
            />
          )}

          {/* Empty settled turn diagnostic card (unified with main TurnBlock) */}
          {isEmptySettledFinal && (
            <TurnEmptyDiagnosticCard
              kind={emptyDiagnosticKind}
              policyRejections={policyRejections}
              stopReason={turn.assistantFinal?.stopReason}
              testId="sidechat-empty-diagnostic-card"
              policyItemTestId="sidechat-policy-rejection-item"
              toolErrorHint="可展开上方工具记录查看报错详情，或重新发送提问。"
              policyFooter={
                canOfferEnableCanRun ? (
                  <div className="nous-turn-diagnostic-actions">
                    {rawUserText && onEnableCanRunAndRetry && (
                      <button
                        type="button"
                        data-testid="sidechat-enable-can-run-retry-btn"
                        className="ui-btn ui-btn-primary ui-btn-xs"
                        disabled={busyAction}
                        onClick={() => onEnableCanRunAndRetry(rawUserText)}
                      >
                        <RefreshCw size={11} />
                        <span>开启「L1 自动」并重试</span>
                      </button>
                    )}
                    {onEnableCanRun && (
                      <button
                        type="button"
                        data-testid="sidechat-enable-can-run-btn"
                        className="ui-btn ui-btn-xs"
                        disabled={busyAction}
                        onClick={onEnableCanRun}
                      >
                        <Shield size={11} />
                        <span>开启「L1 自动」</span>
                      </button>
                    )}
                  </div>
                ) : hasL0Denial && parentIsReadOnly ? (
                  <div className="nous-turn-diagnostic-hint">
                    主会话为只读权限（L0），旁聊不可开启命令执行；可改为结合主会话记录直接提问。
                  </div>
                ) : (
                  <div className="nous-turn-diagnostic-hint">
                    可展开上方工具记录查看拦截详情，或调整提问后重试。
                  </div>
                )
              }
            />
          )}

          {preservedPartialText && (
            <TurnPreservedPartialCard
              partialText={preservedPartialText}
              eventId={`sidechat_partial_${turn.turnIndex}`}
              theme={theme}
              testId="sidechat-error-partial-text"
              copyBtnTestId="sidechat-copy-partial-text-btn"
              copied={copiedKey === partialCopyKey}
              onCopy={() => void handleCopyText(partialCopyKey, preservedPartialText)}
              onOpenFile={onOpenFile}
              onOpenWebPreview={onOpenWebPreview}
              linkContext={linkContext}
            />
          )}

          {turn.error && (
            <TurnErrorBanner
              code={turn.error.code}
              message={turn.error.message}
              fallbackMessage="旁聊执行失败"
              testId="sidechat-error-box"
            />
          )}

          {turn.cancelled && !turn.error && !hasSettledFinalText && !isEmptySettledFinal && (
            <TurnCancelledNotice
              testId="sidechat-cancelled-card"
              label="本轮生成已取消"
            />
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
  const parentIsNonOwnerLocked = useMemo(() => {
    if (!session) return true;
    if (session.ownerLockedReadonly) return true;
    if (
      typeof session.source === "string" &&
      /(?:^|[:/_-])(?:non[_-]?owner|guest|external[_-]?l0)(?:$|[:/_-])/i.test(session.source)
    ) {
      return true;
    }
    return false;
  }, [session]);
  const parentEffectivePermissionMode = useMemo<SessionPermissionMode>(() => {
    if (!session || parentIsNonOwnerLocked) return "read_only";
    if (session.permissionMode) return session.permissionMode;
    if (bot?.permissionMode) return bot.permissionMode;
    if (bot?.permissionPolicy === "L0") return "read_only";
    if (bot?.acpPermissionPolicy === "strict_ask") return "ask";
    return "full_access";
  }, [bot?.acpPermissionPolicy, bot?.permissionMode, bot?.permissionPolicy, parentIsNonOwnerLocked, session]);
  const parentIsReadOnly = parentEffectivePermissionMode === "read_only";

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
  const [eventPagesBySidechat, setEventPagesBySidechat] = useState<
    Record<string, SessionEventPageState>
  >({});
  const eventPagesBySidechatRef = useRef<Record<string, SessionEventPageState>>(eventPagesBySidechat);
  eventPagesBySidechatRef.current = eventPagesBySidechat;
  const [loadingEvents, setLoadingEvents] = useState(false);
  const [loadingEarlierBySidechat, setLoadingEarlierBySidechat] = useState<Record<string, boolean>>({});
  const loadingEarlierBySidechatRef = useRef<Record<string, boolean>>(loadingEarlierBySidechat);
  loadingEarlierBySidechatRef.current = loadingEarlierBySidechat;
  const sidechatPrependAnchorRef = useRef<{
    sidechatId: string;
    prevScrollHeight: number;
    prevScrollTop: number;
  } | null>(null);
  const sidechatPrevScrollTopRef = useRef<number>(0);
  const sidechatLastScrollHeightRef = useRef<number>(0);
  const sidechatLastClientHeightRef = useRef<number>(0);
  const sidechatHasScrolledAwayFromTopRef = useRef<boolean>(false);
  const sidechatLastUpwardIntentAtRef = useRef<number>(0);
  const sidechatAutoTopLoadCooldownAtRef = useRef<number>(0);
  const sidechatSeenMaxSeqRef = useRef<number>(0);
  const sidechatIsStreamingRef = useRef<boolean>(false);
  const sidechatHasOptimisticRef = useRef<boolean>(false);
  const [optimisticUserText, setOptimisticUserText] = useState<{
    sidechatId: string;
    text: string;
    artifacts?: UploadedArtifactRef[];
  } | null>(null);

  // Composer & lazy draft settings (per-tab draft persisted across tab switches & inspector toggles)
  const [inputText, setInputText] = useState(() =>
    getSidechatTabDraft(parentSessionId, savedSidechatState?.sidechatActiveTabId ?? DRAFT_TAB_ID),
  );
  const [caretPos, setCaretPos] = useState<number>(0);
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [dragOverComposer, setDragOverComposer] = useState(false);
  const [lightboxImageUrl, setLightboxImageUrl] = useState<{ url: string; label: string } | null>(null);
  const attachmentsRef = useRef<PendingAttachment[]>(attachments);
  attachmentsRef.current = attachments;
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());
  const inFlightUploadsRef = useRef<Map<string, Promise<PendingAttachment | null>>>(new Map());
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // `/` Prompt Template Picker & `@` Mention Popup state
  const promptTemplates = usePromptTemplates(active ? hubUrl : "", session?.botId ?? bot?.id ?? null);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [dismissedSlashKey, setDismissedSlashKey] = useState<string | null>(null);
  const [activeTemplateForVars, setActiveTemplateForVars] = useState<PromptTemplateRecord | null>(null);
  const [templateInsertContext, setTemplateInsertContext] = useState<{
    source: "slash" | "popover";
    range: { start: number; end: number } | null;
  }>({ source: "slash", range: null });
  const slashPickerHostRef = useRef<HTMLDivElement | null>(null);
  const [mentionActiveIdx, setMentionActiveIdx] = useState(0);
  const [dismissedMentionStart, setDismissedMentionStart] = useState<number | null>(null);

  const [citations, setCitations] = useState<SidechatCitation[]>([]);
  const [citesExpanded, setCitesExpanded] = useState(false);
  const [citesHovered, setCitesHovered] = useState(false);
  // Default new SideChat to `null` (= dynamically inherit parent session's effectivePermissionMode)
  const [draftPermissionMode, setDraftPermissionMode] = useState<SessionPermissionMode | null>(null);
  const [busyDecisionId, setBusyDecisionId] = useState<string | null>(null);
  const [forkingWorktree, setForkingWorktree] = useState(false);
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
  const inputTextRef = useRef<string>(inputText);
  inputTextRef.current = inputText;
  const activeDraftTabKeyRef = useRef<string>(makeSidechatDraftKey(parentSessionId, activeTabId));

  // Sync per-tab draft text across tab switches and parent session changes
  useEffect(() => {
    const nextKey = makeSidechatDraftKey(parentSessionId, activeTabId);
    if (activeDraftTabKeyRef.current !== nextKey) {
      activeDraftTabKeyRef.current = nextKey;
      const restored = getSidechatTabDraft(parentSessionId, activeTabId);
      setInputText(restored);
      setCaretPos(restored.length);
    }
  }, [parentSessionId, activeTabId]);

  const updateInputTextWithDraft = useCallback(
    (nextVal: string, nextCaret?: number) => {
      setInputText(nextVal);
      if (typeof nextCaret === "number") {
        setCaretPos(nextCaret);
      }
      setSidechatTabDraft(parentSessionId, activeTabIdRef.current, nextVal);
    },
    [parentSessionId],
  );

  // Voice Dictation (1:1 with Main Composer)
  const voice = useVoiceDictation({
    sessionId: activeTabId !== DRAFT_TAB_ID ? activeTabId : (parentSessionId ?? "sidechat"),
    isImeComposing: imeGuard.isRecentlyComposing,
    onFinalTranscript: (recognizedText) => {
      if (!recognizedText.trim()) return;
      const el = textareaRef.current;
      const current = el?.value ?? inputTextRef.current;
      const selStart = el?.selectionStart ?? current.length;
      const selEnd = el?.selectionEnd ?? selStart;
      const { value: nextValue, caret } = insertVoiceTextAtCursor(
        current,
        recognizedText,
        selStart,
        selEnd,
      );
      updateInputTextWithDraft(nextValue, caret);
      window.requestAnimationFrame(() => {
        const targetEl = textareaRef.current;
        if (!targetEl) return;
        targetEl.focus();
        try {
          targetEl.setSelectionRange(caret, caret);
        } catch {
          // ignore selection errors
        }
      });
    },
  });

  // Clean up blob URLs and abort in-flight uploads on unmount
  useEffect(() => {
    const urls = activeBlobUrlsRef.current;
    const controllers = uploadControllersRef.current;
    return () => {
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
      for (const url of urls) revokeAttachmentPreviewUrl(url);
      urls.clear();
    };
  }, []);

  const clearSidechatAttachments = useCallback((opts?: { revokeUrls?: boolean }) => {
    const shouldRevoke = opts?.revokeUrls !== false;
    for (const ctrl of uploadControllersRef.current.values()) ctrl.abort();
    uploadControllersRef.current.clear();
    inFlightUploadsRef.current.clear();
    setAttachments((prev) => {
      if (shouldRevoke) {
        for (const att of prev) {
          if (att.previewUrl) {
            activeBlobUrlsRef.current.delete(att.previewUrl);
            revokeAttachmentPreviewUrl(att.previewUrl);
          }
        }
      }
      return [];
    });
  }, []);

  const removeSidechatAttachment = useCallback((id: string) => {
    const ctrl = uploadControllersRef.current.get(id);
    if (ctrl) {
      ctrl.abort();
      uploadControllersRef.current.delete(id);
    }
    inFlightUploadsRef.current.delete(id);
    setAttachments((prev) => {
      const target = prev.find((x) => x.id === id);
      if (target?.previewUrl) {
        activeBlobUrlsRef.current.delete(target.previewUrl);
        revokeAttachmentPreviewUrl(target.previewUrl);
      }
      return prev.filter((x) => x.id !== id);
    });
  }, []);

  const startSidechatFileUpload = useCallback(
    (
      tempId: string,
      file: File,
      uploadSessionId: string | undefined,
      baseAttachment: PendingAttachment,
    ): Promise<PendingAttachment | null> => {
      const controller = new AbortController();
      uploadControllersRef.current.set(tempId, controller);
      const handleProgress = (prog: UploadArtifactProgress) => {
        if (controller.signal.aborted) return;
        setAttachments((prev) =>
          prev.map((item) =>
            item.id === tempId && item.status === "uploading"
              ? {
                  ...item,
                  uploadStage: "uploading",
                  uploadProgressPct: prog.percent,
                  uploadedBytes: prog.loaded,
                  byteSize: item.byteSize || prog.total || file.size,
                }
              : item,
          ),
        );
      };
      const uploadPromise = uploadArtifact(hubUrl, file, {
        filename: file.name,
        ...(uploadSessionId ? { sessionId: uploadSessionId } : {}),
        onProgress: handleProgress,
        signal: controller.signal,
      })
        .then((uploaded): PendingAttachment | null => {
          if (controller.signal.aborted) return null;
          const resolvedMime = file.type || uploaded.mime;
          const ready: PendingAttachment = {
            ...baseAttachment,
            id: tempId,
            kind: "artifact",
            label: file.name || `图片 (${uploaded.mime})`,
            mimeType: resolvedMime,
            byteSize: file.size || uploaded.byteSize,
            artifact: uploaded,
            status: "ready",
            uploadStage: undefined,
            uploadProgressPct: 100,
            uploadedBytes: file.size || uploaded.byteSize,
            errorMessage: undefined,
            file: undefined,
          };
          setAttachments((prev) => prev.map((item) => (item.id === tempId ? { ...item, ...ready } : item)));
          return ready;
        })
        .catch((err): PendingAttachment | null => {
          if (controller.signal.aborted || isAbortError(err)) return null;
          const message = err instanceof Error ? err.message : "附件上传失败";
          const failed: PendingAttachment = {
            ...baseAttachment,
            id: tempId,
            status: "error",
            uploadStage: undefined,
            uploadProgressPct: undefined,
            uploadedBytes: undefined,
            errorMessage: message,
            file,
          };
          setAttachments((prev) => prev.map((item) => (item.id === tempId ? { ...item, ...failed } : item)));
          toast.error(message);
          return failed;
        })
        .finally(() => {
          uploadControllersRef.current.delete(tempId);
          inFlightUploadsRef.current.delete(tempId);
        });
      inFlightUploadsRef.current.set(tempId, uploadPromise);
      return uploadPromise;
    },
    [hubUrl],
  );

  const handleUploadSidechatFiles = useCallback(
    async (files: FileList | File[]) => {
      const list = Array.from(files);
      if (list.length === 0) return;
      const uploadSid =
        activeTabIdRef.current !== DRAFT_TAB_ID ? activeTabIdRef.current : (parentSessionId ?? undefined);
      const created = list.map((file, idx) => {
        const tempId = `side_att_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
        const resolvedMime = inferClientUploadMimeType(file, file.name);
        const isImg = resolvedMime.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
        const previewUrl =
          isImg && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined;
        if (previewUrl) activeBlobUrlsRef.current.add(previewUrl);
        const attachment: PendingAttachment = {
          id: tempId,
          kind: "artifact",
          label: file.name || (isImg ? "粘贴的图片" : "附件"),
          mimeType: resolvedMime !== "application/octet-stream" ? resolvedMime : file.type || undefined,
          byteSize: file.size,
          previewUrl,
          status: "uploading",
          uploadStage: "uploading",
          uploadProgressPct: 0,
          uploadedBytes: 0,
          file,
        };
        return { tempId, file, attachment };
      });
      setAttachments((prev) => [...prev, ...created.map((c) => c.attachment)]);
      await Promise.allSettled(
        created.map((c) => startSidechatFileUpload(c.tempId, c.file, uploadSid, c.attachment)),
      );
    },
    [parentSessionId, startSidechatFileUpload],
  );

  const handleRetrySidechatAttachment = useCallback(
    (id: string) => {
      const target = attachmentsRef.current.find((a) => a.id === id);
      if (!target || !target.file) return;
      const uploadSid =
        activeTabIdRef.current !== DRAFT_TAB_ID ? activeTabIdRef.current : (parentSessionId ?? undefined);
      const retrying: PendingAttachment = {
        ...target,
        status: "uploading",
        uploadStage: "uploading",
        uploadProgressPct: 0,
        uploadedBytes: 0,
        errorMessage: undefined,
      };
      setAttachments((prev) => prev.map((a) => (a.id === id ? retrying : a)));
      void startSidechatFileUpload(id, target.file, uploadSid, retrying);
    },
    [parentSessionId, startSidechatFileUpload],
  );

  const handleSidechatPaste = useCallback(
    (e: ReactClipboardEvent<HTMLTextAreaElement>) => {
      const items = e.clipboardData?.items;
      const files: File[] = [];
      if (items) {
        for (const item of Array.from(items)) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        void handleUploadSidechatFiles(files);
        return;
      }
      // Tauri / Chromium async clipboard image fallback when pasting an image with empty text payload
      const plainText = e.clipboardData?.getData?.("text/plain") ?? "";
      if (
        !plainText &&
        isTauriDesktop() &&
        typeof navigator !== "undefined" &&
        typeof navigator.clipboard?.read === "function"
      ) {
        void navigator.clipboard
          .read()
          .then(async (clipItems) => {
            const extracted: File[] = [];
            for (const clipItem of clipItems) {
              const imgType = clipItem.types.find((t) => t.startsWith("image/"));
              if (!imgType) continue;
              const blob = await clipItem.getType(imgType);
              const ext = imgType.split("/")[1]?.replace(/[^a-z0-9]/gi, "") || "png";
              extracted.push(
                new File([blob], `clipboard-${Date.now()}.${ext}`, { type: imgType }),
              );
            }
            if (extracted.length > 0) {
              await handleUploadSidechatFiles(extracted);
            }
          })
          .catch(() => undefined);
      }
    },
    [handleUploadSidechatFiles],
  );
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
      setDraftPermissionMode(null);
      setCitations([]);
      setCitesExpanded(false);
      setOptimisticUserText(null);
      setActiveTabId(saved?.sidechatActiveTabId ?? DRAFT_TAB_ID);
      setShowDraftTab(saved?.sidechatShowDraftTab ?? true);
      setUnreadIds(new Set());
      setEventPagesBySidechat({});
      setLoadingEarlierBySidechat({});
      sidechatPrependAnchorRef.current = null;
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
      const hasExisting = (eventPagesBySidechatRef.current[sidechatId]?.events.length ?? 0) > 0;
      if (!hasExisting) {
        setLoadingEvents(true);
      }
      try {
        const res = await fetchSessionEvents(hubUrl, sidechatId, {
          turnsLimit: SIDECHAT_INITIAL_TURNS_LIMIT,
          maxEvents: SIDECHAT_MAX_EVENTS_PER_PAGE,
        });
        if (Array.isArray(res.events)) {
          const incoming = res.events;
          const incomingHasMore = Boolean(res.hasMore);
          setEventPagesBySidechat((prev) => {
            const current = prev[sidechatId] ?? EMPTY_SESSION_EVENT_PAGE_STATE;
            const merged = mergeSessionTailPage(current, incoming, incomingHasMore);
            return { ...prev, [sidechatId]: merged.state };
          });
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

  const loadEarlierEventsForSidechat = useCallback(
    async (sidechatId: string) => {
      if (!hubUrl || !sidechatId || sidechatId === DRAFT_TAB_ID) return;
      if (loadingEarlierBySidechatRef.current[sidechatId]) return;
      const currentPage = eventPagesBySidechatRef.current[sidechatId];
      if (!currentPage || !currentPage.hasMore || currentPage.events.length === 0) return;
      const earliestSeq = getEarliestEventSeq(currentPage.events);
      if (!earliestSeq || earliestSeq <= 1) {
        setEventPagesBySidechat((prev) => {
          const cur = prev[sidechatId];
          if (!cur || !cur.hasMore) return prev;
          return { ...prev, [sidechatId]: { ...cur, hasMore: false } };
        });
        return;
      }

      loadingEarlierBySidechatRef.current = {
        ...loadingEarlierBySidechatRef.current,
        [sidechatId]: true,
      };
      setLoadingEarlierBySidechat((prev) => ({ ...prev, [sidechatId]: true }));
      try {
        const res = await fetchSessionEvents(hubUrl, sidechatId, {
          beforeSeq: earliestSeq,
          turnsLimit: SIDECHAT_PAGE_TURNS_LIMIT,
          maxEvents: SIDECHAT_MAX_EVENTS_PER_PAGE,
        });
        const older = Array.isArray(res.events) ? res.events : [];
        const container = streamRef.current;
        if (container && activeTabIdRef.current === sidechatId && older.length > 0) {
          sidechatPrependAnchorRef.current = {
            sidechatId,
            prevScrollHeight: container.scrollHeight,
            prevScrollTop: container.scrollTop,
          };
          // Prepending older history implies reading earlier content; lock reading so bottom-follow never hijacks
          sidechatLockedReadingRef.current = true;
          sidechatAtBottomRef.current = false;
        }
        setEventPagesBySidechat((prev) => {
          const cur = prev[sidechatId] ?? EMPTY_SESSION_EVENT_PAGE_STATE;
          const prepended = mergePrependedSessionPage(cur, older, Boolean(res.hasMore));
          return { ...prev, [sidechatId]: prepended.state };
        });
      } catch (err) {
        if (sidechatPrependAnchorRef.current?.sidechatId === sidechatId) {
          sidechatPrependAnchorRef.current = null;
        }
        toast.error(err instanceof Error ? err.message : "加载更早旁聊消息失败");
      } finally {
        loadingEarlierBySidechatRef.current = {
          ...loadingEarlierBySidechatRef.current,
          [sidechatId]: false,
        };
        setLoadingEarlierBySidechat((prev) => ({ ...prev, [sidechatId]: false }));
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
  }, [active, parentSessionId, sidechats, loadSidechats, loadEventsForSidechat]);

  const activePageState = useMemo(
    () =>
      activeSidechat
        ? (eventPagesBySidechat[activeSidechat.id] ?? EMPTY_SESSION_EVENT_PAGE_STATE)
        : EMPTY_SESSION_EVENT_PAGE_STATE,
    [activeSidechat, eventPagesBySidechat],
  );
  const activeLoadingEarlier = Boolean(
    activeSidechat && loadingEarlierBySidechat[activeSidechat.id],
  );

  // Merge durable events with live hydrated terminal events from liveStreamStore
  const mergedEvents = useMemo(() => {
    if (!activeSidechat) return [];
    return mergeHydratedDurableEvents(
      activePageState.events,
      liveSnapshot.liveDurableEvents,
      activeSidechat.id,
    );
  }, [activeSidechat, activePageState.events, liveSnapshot.liveDurableEvents]);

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
  sidechatIsStreamingRef.current = isActiveSidechatStreaming;
  sidechatHasOptimisticRef.current = hasPendingOptimisticTurn;

  // Reset sidechat scroll lock whenever switching parent session or sidechat tab
  useEffect(() => {
    sidechatAtBottomRef.current = true;
    sidechatLockedReadingRef.current = false;
    sidechatLastUserIntentAtRef.current = 0;
    sidechatLastUpwardIntentAtRef.current = 0;
    sidechatProgrammaticGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    sidechatPrependAnchorRef.current = null;
    sidechatPrevScrollTopRef.current = 0;
    sidechatLastScrollHeightRef.current = 0;
    sidechatLastClientHeightRef.current = 0;
    sidechatHasScrolledAwayFromTopRef.current = false;
    sidechatAutoTopLoadCooldownAtRef.current = 0;
    sidechatSeenMaxSeqRef.current = 0;
    setShowSidechatScrollBottomBtn(false);
    setSidechatHasNewReply(false);
  }, [parentSessionId, activeTabId]);

  const pinSidechatToBottom = useCallback((behavior: ScrollBehavior = "instant") => {
    const el = streamRef.current;
    sidechatAtBottomRef.current = true;
    sidechatLockedReadingRef.current = false;
    sidechatPrependAnchorRef.current = null;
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
    sidechatPrevScrollTopRef.current = el.scrollTop;
    if (el.scrollTop > 120) {
      sidechatHasScrolledAwayFromTopRef.current = true;
    }
  }, []);

  const handleSidechatUserScrollIntent = useCallback(
    (directionHint?: "up" | "down" | "unknown") => {
      const now = Date.now();
      sidechatLastUserIntentAtRef.current = now;
      sidechatProgrammaticGuardUntilRef.current = 0;
      if (directionHint === "up") {
        sidechatLastUpwardIntentAtRef.current = now;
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
    const prevTop = sidechatPrevScrollTopRef.current;
    const currentTop = el.scrollTop;
    const prevScrollHeight = sidechatLastScrollHeightRef.current;
    const currentScrollHeight = el.scrollHeight;
    const prevClientHeight = sidechatLastClientHeightRef.current;
    const currentClientHeight = el.clientHeight;
    const scrollHeightChanged =
      prevScrollHeight > 0 && currentScrollHeight > 0 && currentScrollHeight !== prevScrollHeight;
    const shrinkDelta =
      prevClientHeight > 0 && currentClientHeight > 0 && currentClientHeight < prevClientHeight
        ? prevClientHeight - currentClientHeight
        : 0;
    sidechatPrevScrollTopRef.current = currentTop;
    if (currentScrollHeight > 0) sidechatLastScrollHeightRef.current = currentScrollHeight;
    if (currentClientHeight > 0) sidechatLastClientHeightRef.current = currentClientHeight;
    if (currentTop > 120) {
      sidechatHasScrolledAwayFromTopRef.current = true;
    }

    const distanceFromBottom = currentScrollHeight - currentTop - currentClientHeight;
    const guardActive = now < sidechatProgrammaticGuardUntilRef.current;
    const isLayoutOrActiveTurnShift = Boolean(
      scrollHeightChanged ||
        shrinkDelta > 0 ||
        guardActive ||
        sidechatIsStreamingRef.current ||
        sidechatHasOptimisticRef.current,
    );
    const nextState = resolveScrollLockStateOnScroll({
      distanceFromBottom,
      prevUserLockedReading: sidechatLockedReadingRef.current,
      nowMs: now,
      lastUserScrollIntentAtMs: sidechatLastUserIntentAtRef.current,
      clientHeightShrinkDelta: shrinkDelta,
      prevUserAtBottom: sidechatAtBottomRef.current,
      isProgrammaticScrollGuardActive: guardActive,
      isLayoutOrActiveTurnShift,
    });
    if (guardActive && nextState.userAtBottom && !nextState.userLockedReading && distanceFromBottom > 1) {
      el.scrollTop = el.scrollHeight;
      sidechatPrevScrollTopRef.current = el.scrollTop;
    }
    sidechatAtBottomRef.current = nextState.userAtBottom;
    sidechatLockedReadingRef.current = nextState.userLockedReading;
    if (nextState.userAtBottom && !nextState.userLockedReading) {
      setSidechatHasNewReply(false);
    }
    const canScroll = currentScrollHeight > currentClientHeight + 48;
    setShowSidechatScrollBottomBtn(!nextState.userAtBottom && canScroll);

    const activeId = activeTabIdRef.current;
    if (activeId && activeId !== DRAFT_TAB_ID) {
      const page = eventPagesBySidechatRef.current[activeId];
      const hasRecentUpwardIntent =
        sidechatLastUpwardIntentAtRef.current > 0 &&
        now - sidechatLastUpwardIntentAtRef.current <= 1200;
      if (
        shouldAutoLoadEarlierOnScroll({
          canScroll,
          scrollTop: currentTop,
          prevScrollTop: prevTop,
          hasScrolledAwayFromTop: sidechatHasScrolledAwayFromTopRef.current,
          hasRecentUpwardUserIntent: hasRecentUpwardIntent,
          hasMore: Boolean(page?.hasMore),
          loadingInitial: loadingEvents,
          loadingEarlier: Boolean(loadingEarlierBySidechatRef.current[activeId]),
          isProgrammaticGuardActive: guardActive,
          nowMs: now,
          lastAutoLoadAtMs: sidechatAutoTopLoadCooldownAtRef.current,
        })
      ) {
        sidechatAutoTopLoadCooldownAtRef.current = now;
        void loadEarlierEventsForSidechat(activeId);
      }
    }
  }, [loadingEvents, loadEarlierEventsForSidechat]);

  // Track unseen tail replies arriving while user is reading earlier sidechat history
  // (keyed by maxSeq so prepending older turns NEVER falsely triggers "有新回复")
  const latestMergedSeq = useMemo(() => getLatestEventSeq(mergedEvents), [mergedEvents]);
  useEffect(() => {
    if (latestMergedSeq <= 0) return;
    if (sidechatSeenMaxSeqRef.current === 0) {
      sidechatSeenMaxSeqRef.current = latestMergedSeq;
      return;
    }
    if (latestMergedSeq > sidechatSeenMaxSeqRef.current) {
      if (sidechatLockedReadingRef.current || !sidechatAtBottomRef.current) {
        setSidechatHasNewReply(true);
      }
      sidechatSeenMaxSeqRef.current = latestMergedSeq;
    }
  }, [latestMergedSeq]);

  // Synchronously restore scroll anchor on prepend OR pin to bottom when actively following
  useLayoutEffect(() => {
    const el = streamRef.current;
    if (!el || !active) return;

    const prependAnchor = sidechatPrependAnchorRef.current;
    if (prependAnchor && prependAnchor.sidechatId === activeTabIdRef.current) {
      sidechatPrependAnchorRef.current = null;
      const restoredTop = computePrependRestoredScrollTop({
        prevScrollHeight: prependAnchor.prevScrollHeight,
        prevScrollTop: prependAnchor.prevScrollTop,
        nextScrollHeight: el.scrollHeight,
        stickToBottom: false,
        isRunning: sidechatIsStreamingRef.current,
        userLockedReading: sidechatLockedReadingRef.current,
        userAtBottom: sidechatAtBottomRef.current,
      });
      el.scrollTop = restoredTop;
      sidechatPrevScrollTopRef.current = el.scrollTop;
      sidechatLastScrollHeightRef.current = el.scrollHeight;
      sidechatLastClientHeightRef.current = el.clientHeight;
      if (el.scrollTop > 120) {
        sidechatHasScrolledAwayFromTopRef.current = true;
      }
      return;
    }

    if (sidechatLockedReadingRef.current || !sidechatAtBottomRef.current) {
      return;
    }
    sidechatProgrammaticGuardUntilRef.current = Date.now() + PROGRAMMATIC_SCROLL_GUARD_MS;
    el.scrollTop = el.scrollHeight;
    sidechatPrevScrollTopRef.current = el.scrollTop;
    sidechatLastScrollHeightRef.current = el.scrollHeight;
    sidechatLastClientHeightRef.current = el.clientHeight;
    if (el.scrollTop > 120) {
      sidechatHasScrolledAwayFromTopRef.current = true;
    }
  }, [
    active,
    activeSidechat?.id,
    mergedEvents,
    liveSnapshot.liveText,
    liveSnapshot.liveThinking,
    optimisticUserText,
  ]);

  const syncSidechatTextarea = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    syncSidechatTextareaHeight(ta);
  }, []);

  // Auto-resize compact textarea (short-circuits empty input to 36px so wrapped placeholder never inflates height)
  useLayoutEffect(() => {
    syncSidechatTextarea();
  }, [inputText, active, syncSidechatTextarea]);

  // Re-sync textarea height when drawer width changes (e.g., collapsed -> expanded or dragged resize)
  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta || typeof ResizeObserver === "undefined") return;
    const target = ta.parentElement ?? ta;
    let lastWidth = target.clientWidth;
    const ro = new ResizeObserver(() => {
      const nextWidth = target.clientWidth;
      if (nextWidth === lastWidth && ta.value.length > 0) return;
      lastWidth = nextWidth;
      syncSidechatTextarea();
    });
    ro.observe(target);
    return () => ro.disconnect();
  }, [active, syncSidechatTextarea]);

  const focusComposerSoon = useCallback(() => {
    requestAnimationFrame(() => {
      textareaRef.current?.focus({ preventScroll: true });
    });
  }, []);

  // Wait for any in-flight SideChat attachment uploads & return ready artifact refs (or null on failure)
  const collectReadySidechatArtifacts = useCallback(async (): Promise<{
    ok: boolean;
    artifactRefs: UploadedArtifactRef[];
    snapshot: PendingAttachment[];
  }> => {
    let current = attachmentsRef.current;
    const uploadingIds = current.filter((a) => a.status === "uploading").map((a) => a.id);
    if (uploadingIds.length > 0) {
      const settledMap = new Map<string, PendingAttachment>();
      const pendingPromises = uploadingIds
        .map((id) => inFlightUploadsRef.current.get(id))
        .filter((p): p is Promise<PendingAttachment | null> => Boolean(p));
      const results = await Promise.allSettled(pendingPromises);
      for (const r of results) {
        if (r.status === "fulfilled" && r.value) {
          settledMap.set(r.value.id, r.value);
        }
      }
      current = attachmentsRef.current.map((a) => settledMap.get(a.id) ?? a);
    }
    const failedCount = current.filter((a) => a.status === "error").length;
    if (failedCount > 0) {
      toast.error(`有 ${failedCount} 个附件上传失败，请重试或移除后再发送`);
      return { ok: false, artifactRefs: [], snapshot: current };
    }
    const artifactRefs = current
      .filter((a) => a.kind === "artifact" && a.artifact)
      .map((a) => a.artifact!);
    return { ok: true, artifactRefs, snapshot: [...current] };
  }, []);

  // Send turn (lazily creates sidechat if currently on blank draft tab!)
  const sendQuestion = useCallback(
    async (overrideQuestion?: string, opts?: { forceNewTab?: boolean }) => {
      if (!parentSessionId || !session) return;
      if (session.edgeKind === "sidechat") {
        toast.error("旁聊里不能再开旁聊");
        return;
      }
      const isUsingComposerInput = overrideQuestion === undefined;
      const rawQ = (overrideQuestion ?? inputText).trim();
      const activeCites = isUsingComposerInput ? citations : [];
      if (!rawQ && activeCites.length === 0 && (!isUsingComposerInput || attachmentsRef.current.length === 0)) {
        return;
      }

      setSending(true);
      let artifactRefs: UploadedArtifactRef[] = [];
      let snapshotAttachments: PendingAttachment[] = [];
      if (isUsingComposerInput && attachmentsRef.current.length > 0) {
        const collected = await collectReadySidechatArtifacts();
        if (!collected.ok) {
          setSending(false);
          return;
        }
        artifactRefs = collected.artifactRefs;
        snapshotAttachments = collected.snapshot;
      }

      const composedPrompt =
        formatCitationsForPrompt(activeCites, rawQ) ||
        (artifactRefs.length > 0 ? "请查看附加的文件/截图。" : "");
      if (!composedPrompt && artifactRefs.length === 0) {
        setSending(false);
        return;
      }

      const snapshotInputText = inputText;
      const snapshotCitations = citations;
      const snapshotCitesExpanded = citesExpanded;
      const tabIdBeforeSend = activeTabIdRef.current;
      let targetSid: string | null = null;
      let prevSidechatStatus: SidechatSummary["status"] | null = null;

      if (isUsingComposerInput) {
        setInputText("");
        setCaretPos(0);
        clearSidechatTabDraft(parentSessionId, tabIdBeforeSend);
        setCitations([]);
        setCitesExpanded(false);
        clearSidechatAttachments({ revokeUrls: false });
      }

      try {
        let targetSidechat = opts?.forceNewTab ? null : activeSidechat;
        if (!targetSidechat) {
          const created = await createSidechat(hubUrl, parentSessionId, {
            firstQuestion: rawQ || activeCites[0]?.text || "旁聊提问",
            ...(draftProvider ? { provider: draftProvider } : {}),
            ...(draftModel ? { model: draftModel } : {}),
            ...(draftEffort ? { effort: draftEffort } : {}),
            permissionMode: parentIsReadOnly ? "read_only" : draftPermissionMode,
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
        setOptimisticUserText({
          sidechatId: sid,
          text: composedPrompt,
          ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
        });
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
            ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
          }),
        });
        for (const att of snapshotAttachments) {
          if (att.previewUrl) {
            activeBlobUrlsRef.current.delete(att.previewUrl);
            revokeAttachmentPreviewUrl(att.previewUrl);
          }
        }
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
          setSidechatTabDraft(parentSessionId, tabIdBeforeSend, snapshotInputText);
          setCitations(snapshotCitations);
          setCitesExpanded(snapshotCitesExpanded);
          if (snapshotAttachments.length > 0) setAttachments(snapshotAttachments);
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
      clearSidechatAttachments,
      collectReadySidechatArtifacts,
      draftPermissionMode,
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

  // Live Steer while a SideChat turn is actively streaming (`Alt+Enter` or Steer button)
  const handleSteerSidechat = useCallback(async () => {
    if (!activeSidechat || !parentSessionId || sending) return;
    const rawQ = inputText.trim();
    if (!rawQ && attachmentsRef.current.length === 0) return;

    setSending(true);
    let artifactRefs: UploadedArtifactRef[] = [];
    let snapshotAttachments: PendingAttachment[] = [];
    if (attachmentsRef.current.length > 0) {
      const collected = await collectReadySidechatArtifacts();
      if (!collected.ok) {
        setSending(false);
        return;
      }
      artifactRefs = collected.artifactRefs;
      snapshotAttachments = collected.snapshot;
    }
    const textToSteer = rawQ || "请查看附加的文件/截图。";
    const snapshotText = inputText;
    setInputText("");
    setCaretPos(0);
    clearSidechatTabDraft(parentSessionId, activeSidechat.id);
    clearSidechatAttachments({ revokeUrls: false });

    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeSidechat.id)}/steer`, {
        method: "POST",
        body: JSON.stringify({
          text: textToSteer,
          ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
        }),
      });
      for (const att of snapshotAttachments) {
        if (att.previewUrl) {
          activeBlobUrlsRef.current.delete(att.previewUrl);
          revokeAttachmentPreviewUrl(att.previewUrl);
        }
      }
      toast.success("已发送旁聊实时纠偏指令");
      void loadEventsForSidechat(activeSidechat.id);
    } catch (err) {
      setInputText(snapshotText);
      setSidechatTabDraft(parentSessionId, activeSidechat.id, snapshotText);
      if (snapshotAttachments.length > 0) setAttachments(snapshotAttachments);
      toast.error(err instanceof Error ? err.message : "旁聊实时纠偏失败");
    } finally {
      setSending(false);
    }
  }, [
    activeSidechat,
    clearSidechatAttachments,
    collectReadySidechatArtifacts,
    hubUrl,
    inputText,
    loadEventsForSidechat,
    parentSessionId,
    sending,
  ]);

  const processOpenSidechatDetail = useCallback(
    (detail: OpenSidechatEventDetail) => {
      if (detail.parentSessionId && parentSessionId && detail.parentSessionId !== parentSessionId) {
        return;
      }
      if (!markOpenSidechatConsumed(detail._eventId)) {
        return;
      }
      if (detail.sidechatId) {
        setActiveTabId(detail.sidechatId);
        setShowDraftTab(false);
      } else if (detail.newTab) {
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
        setEventPagesBySidechat((prev) => {
          if (!(sidechatId in prev)) return prev;
          const next = { ...prev };
          delete next[sidechatId];
          return next;
        });
        toast.success("已删除旁聊记录");
        void loadSidechats();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "删除旁聊失败");
      }
    },
    [hubUrl, loadSidechats],
  );

  const handleSetPermissionMode = useCallback(
    async (nextMode: SessionPermissionMode | null) => {
      if (parentIsNonOwnerLocked || togglingCanRun) return;
      if (
        nextMode !== null &&
        SESSION_PERMISSION_MODE_RANK[nextMode] >
          SESSION_PERMISSION_MODE_RANK[parentEffectivePermissionMode]
      ) {
        return;
      }
      const prevMode = activeSidechat ? (activeSidechat.permissionMode ?? null) : draftPermissionMode;
      if (nextMode === prevMode) return;
      if (!activeSidechat) {
        setDraftPermissionMode(nextMode);
        return;
      }
      setTogglingCanRun(true);
      const nextEffective =
        nextMode === null
          ? parentEffectivePermissionMode
          : SESSION_PERMISSION_MODE_RANK[nextMode] <=
              SESSION_PERMISSION_MODE_RANK[parentEffectivePermissionMode]
            ? nextMode
            : parentEffectivePermissionMode;
      setSidechats((prev) =>
        prev.map((s) =>
          s.id === activeSidechat.id
            ? {
                ...s,
                permissionMode: nextMode,
                effectivePermissionMode: nextEffective,
                canRun: nextEffective !== "read_only",
              }
            : s,
        ),
      );
      try {
        const res = await updateSidechat(hubUrl, activeSidechat.id, { permissionMode: nextMode });
        setSidechats((prev) =>
          prev.map((s) => (s.id === activeSidechat.id ? res.sidechat : s)),
        );
        const modeLabels: Record<string, string> = {
          inherit: "跟随主会话",
          full_access: "完全访问 (Full Access)",
          auto_edit: "自动编辑 (Auto Edit)",
          ask: "每次询问 (Ask)",
          read_only: "只读 (Read Only)",
        };
        toast.success(`旁聊权限已切换为：${modeLabels[nextMode ?? "inherit"] ?? nextMode}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "更新权限失败");
        void loadSidechats();
      } finally {
        setTogglingCanRun(false);
      }
    },
    [
      activeSidechat,
      draftPermissionMode,
      hubUrl,
      loadSidechats,
      parentEffectivePermissionMode,
      parentIsNonOwnerLocked,
      togglingCanRun,
    ],
  );

  const handleResolveSidechatApproval = useCallback(
    async (approvalId: string, decision: ApprovalDecision) => {
      if (!activeSidechat) return;
      try {
        await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
          method: "POST",
          body: JSON.stringify({
            sessionId: activeSidechat.id,
            decision,
            resolvedBy: "owner",
          }),
        });
        toast.success(decision === "reject" ? "已拒绝该操作" : "已批准该操作");
        await loadEventsForSidechat(activeSidechat.id);
        void loadSidechats();
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "处理审批失败");
      }
    },
    [activeSidechat, hubUrl, loadEventsForSidechat, loadSidechats, onRefresh],
  );

  const handleAnswerSidechatDecision = useCallback(
    async (
      decisionId: string,
      payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
    ) => {
      if (!activeSidechat) return;
      setBusyDecisionId(decisionId);
      try {
        await hubFetch(hubUrl, `/api/v1/decisions/${encodeURIComponent(decisionId)}/answer`, {
          method: "POST",
          body: JSON.stringify(payload),
        });
        toast.success("已提交决策回答");
        await loadEventsForSidechat(activeSidechat.id);
        void loadSidechats();
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "提交决策失败");
      } finally {
        setBusyDecisionId(null);
      }
    },
    [activeSidechat, hubUrl, loadEventsForSidechat, loadSidechats, onRefresh],
  );

  const handleDismissSidechatDecision = useCallback(
    async (decisionId: string) => {
      if (!activeSidechat) return;
      setBusyDecisionId(decisionId);
      try {
        await hubFetch(hubUrl, `/api/v1/decisions/${encodeURIComponent(decisionId)}/dismiss`, {
          method: "POST",
          body: JSON.stringify({ dismissedBy: "owner" }),
        });
        toast.success("已忽略该决策请求");
        await loadEventsForSidechat(activeSidechat.id);
        void loadSidechats();
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "忽略决策失败");
      } finally {
        setBusyDecisionId(null);
      }
    },
    [activeSidechat, hubUrl, loadEventsForSidechat, loadSidechats, onRefresh],
  );

  const handleForkIsolatedWorktree = useCallback(async () => {
    const targetId = activeSidechat?.id ?? parentSessionId;
    if (!targetId || forkingWorktree) return;
    setForkingWorktree(true);
    try {
      const forked = await forkSession(hubUrl, targetId, {
        cloneWorktree: true,
        includeUncommitted: true,
      });
      toast.success(`已分叉至独立工作树会话：${forked.session.title || forked.session.id}`);
      onRefresh?.();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "分叉独立工作树失败");
    } finally {
      setForkingWorktree(false);
    }
  }, [activeSidechat?.id, forkingWorktree, hubUrl, onRefresh, parentSessionId]);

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
      if (parentIsNonOwnerLocked || parentIsReadOnly || togglingCanRun || sending || isActiveSidechatStreaming) return;
      if (!activeSidechat) {
        setDraftPermissionMode(null);
        if (promptText) {
          void sendQuestion(promptText);
        }
        return;
      }
      setTogglingCanRun(true);
      try {
        if (!activeSidechat.canRun) {
          setSidechats((prev) =>
            prev.map((s) =>
              s.id === activeSidechat.id
                ? {
                    ...s,
                    permissionMode: null,
                    effectivePermissionMode: parentEffectivePermissionMode,
                    canRun: true,
                  }
                : s,
            ),
          );
          const res = await updateSidechat(hubUrl, activeSidechat.id, { permissionMode: null });
          setSidechats((prev) =>
            prev.map((s) => (s.id === activeSidechat.id ? res.sidechat : s)),
          );
          toast.success("已切换为跟随主会话权限");
        }
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "切换旁聊权限失败");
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
      parentEffectivePermissionMode,
      parentIsNonOwnerLocked,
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

  // `/` Prompt Template Picker & `@` Mention computed lists
  const activeSlashRange = useMemo(() => {
    const range = detectActiveSlashTemplateRange(inputText, caretPos);
    if (!range) return null;
    if (dismissedSlashKey === `${range.start}:${inputText}`) return null;
    return range;
  }, [inputText, caretPos, dismissedSlashKey]);

  useEffect(() => {
    if (dismissedSlashKey !== null) {
      const range = detectActiveSlashTemplateRange(inputText, caretPos);
      if (!range || dismissedSlashKey !== `${range.start}:${inputText}`) {
        setDismissedSlashKey(null);
      }
    }
  }, [inputText, caretPos, dismissedSlashKey]);

  const slashPickerEntries = useMemo(() => {
    if (activeSlashRange !== null) {
      return buildSlashPickerEntries({
        templates: promptTemplates,
        commands: [],
        query: activeSlashRange.query,
        includeCommands: false,
      });
    }
    return [] as SlashPickerEntry[];
  }, [activeSlashRange, promptTemplates]);

  const showSlashPicker = activeSlashRange !== null && slashPickerEntries.length > 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [activeSlashRange?.query]);

  const insertSidechatTemplateBody = useCallback(
    (renderedText: string, ctx: { source: "slash" | "popover"; range: { start: number; end: number } | null }) => {
      const current = inputTextRef.current;
      let nextText: string;
      let nextCaret: number;
      if (ctx.source === "slash" && ctx.range) {
        const applied = applySlashTemplateInsertion(current, ctx.range, renderedText);
        nextText = applied.nextText;
        nextCaret = applied.nextCaret;
      } else if (!current.trim()) {
        nextText = renderedText;
        nextCaret = renderedText.length;
      } else {
        const sep = current.endsWith("\n") ? "\n" : "\n\n";
        nextText = `${current}${sep}${renderedText}`;
        nextCaret = nextText.length;
      }
      updateInputTextWithDraft(nextText, nextCaret);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {
          // ignore
        }
      });
    },
    [updateInputTextWithDraft],
  );

  const handleSelectSidechatSlashEntry = useCallback(
    (entry: SlashPickerEntry) => {
      const source: "slash" | "popover" = "slash";
      const rangeSnapshot = activeSlashRange
        ? { start: activeSlashRange.start, end: activeSlashRange.end }
        : null;
      if (entry.kind !== "template") return;
      const tpl = entry.template;
      const vars = mergeTemplateVariables(tpl.variables, tpl.body);
      if (vars.length === 0) {
        insertSidechatTemplateBody(tpl.body, { source, range: rangeSnapshot });
        return;
      }
      setTemplateInsertContext({ source, range: rangeSnapshot });
      setActiveTemplateForVars(tpl);
    },
    [activeSlashRange, insertSidechatTemplateBody],
  );

  const sidechatMentionItems = useMemo(
    () =>
      buildComposerMentionItems({
        bots: Array.isArray(bots) ? bots : [],
        workstreams: [],
        nodes: node ? [node] : [],
        turns,
      }),
    [bots, node, turns],
  );

  const activeMentionRange = useMemo(
    () => (showSlashPicker ? null : detectActiveMentionQuery(inputText, caretPos)),
    [inputText, caretPos, showSlashPicker],
  );
  const matchedMentionItems = useMemo(
    () =>
      activeMentionRange && activeMentionRange.start !== dismissedMentionStart
        ? filterMentionItems(sidechatMentionItems, activeMentionRange.query)
        : [],
    [activeMentionRange, dismissedMentionStart, sidechatMentionItems],
  );
  const showMentionMenu = matchedMentionItems.length > 0;

  useEffect(() => {
    setMentionActiveIdx(0);
    if (!activeMentionRange) setDismissedMentionStart(null);
  }, [activeMentionRange?.start, activeMentionRange?.query]);

  const handleSelectSidechatMention = useCallback(
    (item: ComposerMentionItem) => {
      if (!activeMentionRange) return;
      const { nextText, nextCaret } = applyMentionInsertion(inputTextRef.current, activeMentionRange, item);
      setDismissedMentionStart(null);
      updateInputTextWithDraft(nextText, nextCaret);
      window.requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        try {
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {
          // ignore
        }
      });
    },
    [activeMentionRange, updateInputTextWithDraft],
  );

  const handleComposerKeyDown = useCallback(
    (e: ReactKeyboardEvent<HTMLTextAreaElement>) => {
      if (imeGuard.isImeEnterOrComposing(e)) return;

      if (showMentionMenu) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setMentionActiveIdx((i) => (i + 1) % matchedMentionItems.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setMentionActiveIdx((i) => (i - 1 + matchedMentionItems.length) % matchedMentionItems.length);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          if (activeMentionRange) setDismissedMentionStart(activeMentionRange.start);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const picked = matchedMentionItems[mentionActiveIdx] ?? matchedMentionItems[0];
          if (picked) handleSelectSidechatMention(picked);
          return;
        }
      }

      if (showSlashPicker && slashPickerEntries.length > 0) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIdx((i) => (i + 1) % slashPickerEntries.length);
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIdx((i) => (i - 1 + slashPickerEntries.length) % slashPickerEntries.length);
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          if (activeSlashRange) setDismissedSlashKey(`${activeSlashRange.start}:${inputText}`);
          return;
        }
        if (e.key === "Enter" || e.key === "Tab") {
          e.preventDefault();
          const picked = slashPickerEntries[slashActiveIdx] ?? slashPickerEntries[0];
          if (picked) handleSelectSidechatSlashEntry(picked);
          return;
        }
      }

      // Alt+Enter triggers live Steer while SideChat is streaming
      if (
        e.altKey &&
        e.key === "Enter" &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.shiftKey &&
        isActiveSidechatStreaming &&
        !sending
      ) {
        e.preventDefault();
        void handleSteerSidechat();
        return;
      }

      if (shouldTriggerComposerSend(e, sendShortcut)) {
        e.preventDefault();
        if (sending) return;
        if (isActiveSidechatStreaming) {
          void handleSteerSidechat();
        } else {
          void sendQuestion();
        }
      }
    },
    [
      activeMentionRange,
      activeSlashRange,
      handleSelectSidechatMention,
      handleSelectSidechatSlashEntry,
      handleSteerSidechat,
      imeGuard,
      inputText,
      isActiveSidechatStreaming,
      matchedMentionItems,
      mentionActiveIdx,
      sendQuestion,
      sendShortcut,
      sending,
      showMentionMenu,
      showSlashPicker,
      slashActiveIdx,
      slashPickerEntries,
    ],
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

  const currentSidechatProviderEntry = useMemo(
    () =>
      availableProviders.find(
        (p) => normSidechatProv(p.id) === normSidechatProv(currentProvider),
      ) ?? null,
    [availableProviders, currentProvider],
  );

  const activeSidechatModelMeta = useMemo(
    () => currentSidechatProviderEntry?.models.find((m) => m.id === currentModel),
    [currentSidechatProviderEntry, currentModel],
  );

  // Trigger-level effort state strictly tied to the CURRENT SideChat provider/model (never flickers while browsing other popover tabs)
  const currentSidechatEffortState = useMemo(
    () =>
      resolveModelEffortState({
        provider: currentProvider,
        currentEffort,
        modelSupportedEfforts: activeSidechatModelMeta?.supportedEfforts,
        modelSupportsEffort: activeSidechatModelMeta?.supportsEffort,
        providerAvailableEfforts: currentSidechatProviderEntry?.availableEfforts,
        providerSupportsEffort: currentSidechatProviderEntry?.supportsEffort,
        includeCurrentEffort: false,
      }),
    [
      currentProvider,
      currentEffort,
      activeSidechatModelMeta?.supportedEfforts,
      activeSidechatModelMeta?.supportsEffort,
      currentSidechatProviderEntry?.availableEfforts,
      currentSidechatProviderEntry?.supportsEffort,
    ],
  );

  const displayedCurrentSidechatEffort = useMemo(() => {
    if (!currentSidechatEffortState.supportsEffort || currentSidechatEffortState.choices.length === 0) {
      return currentEffort;
    }
    return reconcileEffortForProvider(
      currentEffort,
      currentProvider,
      currentSidechatEffortState.choices,
    );
  }, [
    currentSidechatEffortState.supportsEffort,
    currentSidechatEffortState.choices,
    currentEffort,
    currentProvider,
  ]);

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
  const currentPermissionMode: SessionPermissionMode | null = activeSidechat
    ? (activeSidechat.permissionMode ?? null)
    : draftPermissionMode;
  const currentEffectivePermissionMode: SessionPermissionMode = activeSidechat?.effectivePermissionMode
    ? activeSidechat.effectivePermissionMode
    : currentPermissionMode === null
      ? parentEffectivePermissionMode
      : SESSION_PERMISSION_MODE_RANK[currentPermissionMode] <=
          SESSION_PERMISSION_MODE_RANK[parentEffectivePermissionMode]
        ? currentPermissionMode
        : parentEffectivePermissionMode;
  const currentCanRun = currentEffectivePermissionMode !== "read_only";
  const currentSharesParentWorkspace = activeSidechat
    ? (activeSidechat.sharesParentWorkspace ?? true)
    : true;
  const showSharedWorkspaceConcurrencyBadge = Boolean(
    isParentStreaming && currentSharesParentWorkspace && currentEffectivePermissionMode !== "read_only",
  );
  const PERM_SHORT_LABELS: Record<SessionPermissionMode, string> = {
    full_access: "Full Access",
    auto_edit: "Auto Edit",
    ask: "Ask",
    read_only: "Read Only",
  };
  const isCrossModel = Boolean(
    session && currentModel && currentModel !== session.model,
  );

  // Tab strip visibility: hidden cleanly when only 1 untouched blank draft & 0 closed sidechats
  const showTabStrip = openSidechats.length > 0 || closedSidechats.length > 0;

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
        <div className="sidechat-context-left" style={{ flexWrap: "wrap", rowGap: 4 }}>
          <span>实时同步主会话 · 第 {session.turnCount} 轮</span>
          {isParentStreaming && (
            <span className="sidechat-live-pill">
              <span className="sidechat-pulse-dot" aria-hidden="true" />
              <span>主会话运行中</span>
            </span>
          )}
          {showSharedWorkspaceConcurrencyBadge && (
            <span
              className="sidechat-meta-pill"
              data-testid="sidechat-shared-workspace-badge"
              style={{
                borderColor: "color-mix(in srgb, var(--status-warn) 45%, transparent)",
                background: "var(--status-warn-bg)",
                color: "var(--text-primary)",
                gap: 6,
              }}
              title="主会话正在同一工作树执行；为避免文件写冲突，可切换为只读或分叉独立工作树"
            >
              <span>共享工作区</span>
              <button
                type="button"
                data-testid="sidechat-shared-ws-readonly-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ padding: "0 5px", height: 18, fontSize: 10.5 }}
                disabled={togglingCanRun || parentIsNonOwnerLocked}
                onClick={() => void handleSetPermissionMode("read_only")}
              >
                切只读
              </button>
              <button
                type="button"
                data-testid="sidechat-shared-ws-fork-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ padding: "0 5px", height: 18, fontSize: 10.5 }}
                disabled={forkingWorktree}
                onClick={() => void handleForkIsolatedWorktree()}
              >
                <GitFork size={10} />
                <span>{forkingWorktree ? "分叉中…" : "独立工作树"}</span>
              </button>
            </span>
          )}
          {isCrossModel && (
            <span className="sidechat-meta-pill" title={`独立模型：${currentModelLabel} (${currentModel})（主会话为 ${session.model}）`}>
              <Sparkles size={10} style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
              <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>跨模型 · {currentModelLabel}</span>
            </span>
          )}
        </div>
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
          </div>
        ) : (
          <>
            {activePageState.hasMore && (
              <div className="sidechat-load-earlier-wrap">
                <button
                  type="button"
                  data-testid="sidechat-load-earlier-btn"
                  className="sidechat-load-earlier-btn"
                  disabled={activeLoadingEarlier}
                  onClick={() => {
                    if (activeSidechat?.id) {
                      void loadEarlierEventsForSidechat(activeSidechat.id);
                    }
                  }}
                >
                  {activeLoadingEarlier ? (
                    <Loader2 size={12} className="nous-spin" />
                  ) : (
                    <History size={12} />
                  )}
                  <span>{activeLoadingEarlier ? "正在加载更早消息…" : "加载更早消息"}</span>
                </button>
              </div>
            )}
            {!activePageState.hasMore && activePageState.loadedEarlier && turns.length > 0 && (
              <div className="sidechat-history-start-cap" data-testid="sidechat-history-start-cap">
                <span>已到达旁聊起点</span>
              </div>
            )}
            {loadingEvents && turns.length === 0 && (
              <div style={{ display: "flex", justifyContent: "center", padding: 12, color: "var(--text-muted)" }}>
                <Loader2 size={15} className="nous-spin" />
              </div>
            )}
            {turns.map((turn, idx) => (
              <SidechatTurnItem
                key={turn.turnIndex}
                turn={turn}
                hubUrl={hubUrl}
                sessionId={activeSidechat?.id}
                theme={theme}
                canRun={currentCanRun}
                parentIsReadOnly={parentIsReadOnly}
                isStreaming={isActiveSidechatStreaming && idx === turns.length - 1}
                busyAction={sending || togglingCanRun || isActiveSidechatStreaming}
                busyDecisionId={busyDecisionId}
                onResolveApproval={(approvalId, decision) =>
                  void handleResolveSidechatApproval(approvalId, decision)
                }
                onAnswerDecision={(decisionId, payload) =>
                  void handleAnswerSidechatDecision(decisionId, payload)
                }
                onDismissDecision={(decisionId) => void handleDismissSidechatDecision(decisionId)}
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
              !turns.some((t) => t.userEvent?.text === optimisticUserText.text) && (() => {
                const parsedOptimistic = splitStoredUserCitations(optimisticUserText.text);
                return (
                  <TurnUserMessageBlock
                    rawText={optimisticUserText.text}
                    displayText={parsedOptimistic.question || optimisticUserText.text}
                    citations={parsedOptimistic.citations}
                    artifacts={optimisticUserText.artifacts ?? []}
                    turnIndex={turns.length + 1}
                    createdAt={0}
                    eventId={`sidechat_optimistic_${activeSidechat?.id ?? "draft"}`}
                    hubUrl={hubUrl}
                    theme={theme}
                    copyKey="sidechat_optimistic"
                    copiedKey={null}
                    onCopyText={async () => undefined}
                    onOpenFile={onOpenFile}
                    onOpenWebPreview={onOpenWebPreview}
                    linkContext={linkContext}
                  />
                );
              })()}

            {isActiveSidechatStreaming && (
              <div className="nous-assistant-turn-shell" data-testid="sidechat-live-stream">
                {liveSnapshot.liveThinking && (
                  <ThinkingBlock text={liveSnapshot.liveThinking} live={true} />
                )}
                {liveSnapshot.liveText ? (
                  <div className="nous-assistant-body">
                    <MarkdownRenderer
                      content={liveSnapshot.liveText}
                      eventId={`sidechat_live_${activeSidechat?.id ?? "draft"}`}
                      streaming={true}
                      theme={theme}
                      onFileClick={onOpenFile}
                      onWebPreviewClick={onOpenWebPreview}
                      linkContext={linkContext}
                    />
                  </div>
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

      {/* 5. Floating Glass Composer Dock (aligned 1:1 with main ConversationComposer parity) */}
      <div className="sidechat-composer-dock" style={{ position: "relative" }}>
        {/* Prompt Template Picker (triggered by typing `/`) */}
        <div ref={slashPickerHostRef}>
          <PromptTemplatePicker
            open={showSlashPicker}
            mode="slash"
            entries={slashPickerEntries}
            activeIdx={slashActiveIdx}
            onChangeActiveIdx={setSlashActiveIdx}
            onSelectEntry={handleSelectSidechatSlashEntry}
            onOpenManager={() => {
              dispatchOpenTemplateManager({ botId: session?.botId ?? bot?.id ?? null });
            }}
            onClose={() => {
              if (activeSlashRange) {
                setDismissedSlashKey(`${activeSlashRange.start}:${inputText}`);
              }
              textareaRef.current?.focus();
            }}
          />
        </div>

        {/* `@` Context & File Mention Menu */}
        {showMentionMenu && (
          <div
            className="radix-menu sidechat-mention-menu"
            data-testid="sidechat-mention-menu"
            role="listbox"
            aria-label="旁聊引用上下文"
          >
            <div style={{ padding: "4px 8px", fontSize: 10.5, fontWeight: 600, color: "var(--text-muted)" }}>
              引用 Bot / 节点 / 文件
            </div>
            {matchedMentionItems.map((item, idx) => {
              const selected = idx === mentionActiveIdx;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-testid="sidechat-mention-option"
                  className="radix-menu-item"
                  style={{
                    width: "100%",
                    border: "none",
                    background: selected ? "var(--bg-active)" : "transparent",
                    color: selected ? "var(--accent-primary)" : "var(--text-primary)",
                  }}
                  onMouseEnter={() => setMentionActiveIdx(idx)}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    handleSelectSidechatMention(item);
                  }}
                >
                  <span style={{ fontWeight: 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                    {item.label}
                  </span>
                  {item.subtitle && (
                    <span className="mono" style={{ fontSize: 10, color: "var(--text-muted)", maxWidth: 120, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      {item.subtitle}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}

        <div
          className={`sidechat-composer-card${dragOverComposer ? " sidechat-composer-card--drag-over" : ""}`}
          onDragOver={(e) => {
            if (e.dataTransfer?.types?.includes("Files")) {
              e.preventDefault();
              e.stopPropagation();
              setDragOverComposer(true);
            }
          }}
          onDragLeave={(e) => {
            if (e.currentTarget === e.target) setDragOverComposer(false);
          }}
          onDrop={(e) => {
            if (e.dataTransfer?.files?.length) {
              e.preventDefault();
              e.stopPropagation();
              setDragOverComposer(false);
              void handleUploadSidechatFiles(e.dataTransfer.files);
            }
          }}
        >
        {hasAssistantResponse && (
          <div className="sidechat-action-bar" data-testid="sidechat-action-bar">
            <div className="sidechat-action-left">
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
            </div>
          </div>
        )}

        <div className="sidechat-composer-box">
          {/* Pending Attachments Tray */}
          {attachments.length > 0 && (
            <div className="sidechat-attachments-strip" data-testid="sidechat-attachments-strip">
              {attachments.map((att) => {
                const status = att.status ?? "ready";
                const imgSrc = isImageAttachment(att) ? (att.previewUrl ?? att.artifact?.downloadUrl ?? null) : null;
                if (imgSrc) {
                  return (
                    <div
                      key={att.id}
                      className="sidechat-thumb-card"
                      data-testid="sidechat-image-thumb"
                      data-upload-status={status}
                    >
                      <button
                        type="button"
                        className="sidechat-thumb-btn"
                        aria-label={`预览图片 ${att.label}`}
                        onClick={() => setLightboxImageUrl({ url: imgSrc, label: att.label })}
                      >
                        <img src={imgSrc} alt={att.label} className="sidechat-thumb-img" />
                        {status === "uploading" && (
                          <span className="sidechat-thumb-overlay">
                            <Loader2 size={13} className="nous-spin" />
                            {typeof att.uploadProgressPct === "number" && (
                              <span className="mono" style={{ fontSize: 9 }}>{Math.round(att.uploadProgressPct)}%</span>
                            )}
                          </span>
                        )}
                      </button>
                      {status === "error" && (
                        <button
                          type="button"
                          data-testid="sidechat-attachment-retry-btn"
                          className="sidechat-thumb-retry"
                          title={att.errorMessage || "上传失败，点击重试"}
                          onClick={() => handleRetrySidechatAttachment(att.id)}
                        >
                          <RotateCcw size={11} />
                        </button>
                      )}
                      <button
                        type="button"
                        data-testid="sidechat-attachment-remove-btn"
                        className="sidechat-thumb-remove"
                        aria-label={`移除附件 ${att.label}`}
                        onClick={() => removeSidechatAttachment(att.id)}
                      >
                        <X size={10} />
                      </button>
                    </div>
                  );
                }
                return (
                  <div
                    key={att.id}
                    className="sidechat-file-chip"
                    data-testid="sidechat-file-chip"
                    data-upload-status={status}
                    title={att.errorMessage || att.label}
                  >
                    {status === "uploading" ? (
                      <Loader2 size={11} className="nous-spin" style={{ color: "var(--accent-primary)", flexShrink: 0 }} />
                    ) : (
                      <Paperclip size={11} style={{ color: "var(--text-muted)", flexShrink: 0 }} />
                    )}
                    <span className="sidechat-file-chip-label">{att.label}</span>
                    {status === "uploading" && typeof att.uploadProgressPct === "number" && (
                      <span className="mono" style={{ fontSize: 9.5, color: "var(--text-muted)" }}>
                        {Math.round(att.uploadProgressPct)}%
                      </span>
                    )}
                    {status === "error" && (
                      <button
                        type="button"
                        data-testid="sidechat-attachment-retry-btn"
                        className="sidechat-file-chip-btn"
                        aria-label={`重试上传 ${att.label}`}
                        onClick={() => handleRetrySidechatAttachment(att.id)}
                      >
                        <RotateCcw size={11} color="var(--status-danger)" />
                      </button>
                    )}
                    <button
                      type="button"
                      data-testid="sidechat-attachment-remove-btn"
                      className="sidechat-file-chip-btn"
                      aria-label={`移除附件 ${att.label}`}
                      onClick={() => removeSidechatAttachment(att.id)}
                    >
                      <X size={11} />
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          {/* Voice Dictation Live Interim / Error Pill */}
          {(voice.isListening || voice.interimTranscript) && (
            <div className="sidechat-voice-pill" data-testid="sidechat-voice-interim-pill">
              <span className="sidechat-pulse-dot" aria-hidden="true" />
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {voice.interimTranscript || "正在聆听语音…"}
              </span>
              <button
                type="button"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                style={{ height: 18, padding: "0 5px", fontSize: 10 }}
                onClick={voice.stop}
              >
                停止
              </button>
            </div>
          )}
          {!voice.isListening && voice.error && (
            <div className="sidechat-voice-pill" data-testid="sidechat-voice-error-pill">
              <MicOff size={11} style={{ flexShrink: 0 }} />
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {getVoiceDictationErrorMessage(voice.error)}
              </span>
              <button
                type="button"
                className="sidechat-file-chip-btn"
                aria-label="关闭语音提示"
                onClick={voice.clearError}
              >
                <X size={10} />
              </button>
            </div>
          )}

          <textarea
            ref={textareaRef}
            data-testid="sidechat-composer-input"
            data-send-shortcut={sendShortcut}
            className="sidechat-textarea"
            rows={1}
            style={{
              height: SIDECHAT_TEXTAREA_MIN_HEIGHT_PX,
              minHeight: SIDECHAT_TEXTAREA_MIN_HEIGHT_PX,
              maxHeight: SIDECHAT_TEXTAREA_MAX_HEIGHT_PX,
            }}
            placeholder={
              isActiveSidechatStreaming
                ? "旁聊生成中 · 输入内容按 Alt+Enter 可实时插话纠偏…"
                : `在旁聊中提问、粘贴截图或输入 / 模板…（${sendShortcutLabels.hintText}）`
            }
            value={inputText}
            onChange={(e) => {
              updateInputTextWithDraft(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onKeyUp={(e) => setCaretPos(e.currentTarget.selectionStart ?? e.currentTarget.value.length)}
            onPaste={handleSidechatPaste}
            {...imeGuard.compositionProps}
            onKeyDown={handleComposerKeyDown}
          />

          <div className="sidechat-composer-toolbar">
            <div className="sidechat-toolbar-left">
              <input
                ref={fileInputRef}
                type="file"
                multiple
                style={{ display: "none" }}
                onChange={(e) => {
                  if (e.target.files?.length) {
                    void handleUploadSidechatFiles(e.target.files);
                    e.target.value = "";
                  }
                }}
              />
              <button
                type="button"
                data-testid="sidechat-plus-menu-btn"
                className="sidechat-toolbar-icon-btn"
                onClick={() => fileInputRef.current?.click()}
                aria-label="添加文件或图片"
                title="添加文件或图片"
              >
                <Paperclip size={14} />
              </button>

              <Popover.Root open={modelPopoverOpen} onOpenChange={setModelPopoverOpen}>
              <Popover.Trigger asChild>
                <button
                  type="button"
                  data-testid="sidechat-model-picker"
                  data-provider={currentProvider}
                  data-model={currentModel}
                  data-supports-effort={currentSidechatEffortState.supportsEffort ? "true" : "false"}
                  data-open={modelPopoverOpen ? "true" : "false"}
                  className="sidechat-model-picker-btn nous-model-picker-trigger"
                  title={
                    currentSidechatEffortState.supportsEffort && displayedCurrentSidechatEffort
                      ? `${formatProviderShortBadge(currentProvider)} · ${currentModelLabel} · ${displayedCurrentSidechatEffort}`
                      : `${formatProviderShortBadge(currentProvider)} · ${currentModelLabel}`
                  }
                  aria-label={
                    currentSidechatEffortState.supportsEffort
                      ? `独立切换旁聊模型 (${formatProviderShortBadge(currentProvider)} · ${currentModelLabel} · ${displayedCurrentSidechatEffort})`
                      : `独立切换旁聊模型 (${formatProviderShortBadge(currentProvider)} · ${currentModelLabel})`
                  }
                >
                  <ProviderBrandIcon provider={currentProvider} size={13.5} />
                  <span className="sidechat-model-picker-label nous-composer-model-label">
                    {currentModelLabel}
                  </span>
                  {currentSidechatEffortState.supportsEffort && displayedCurrentSidechatEffort && (
                    <>
                      <span className="sidechat-model-picker-sep nous-composer-pill-sep sidechat-effort-sep" aria-hidden="true">·</span>
                      <span className="sidechat-model-picker-effort nous-composer-effort-label">
                        {displayedCurrentSidechatEffort}
                      </span>
                    </>
                  )}
                  <ChevronDown size={12} className="nous-composer-pill-chevron" />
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
                              <ProviderBrandIcon provider={prov.id} size={12.5} />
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

              {/* Dynamic Inheritance & Monotonic Permission Selector (Follow Parent / Full Access / Auto Edit / Ask / Read Only) */}
              <DropdownMenu.Root>
                <DropdownMenu.Trigger asChild>
                  <button
                    type="button"
                    data-testid="sidechat-permission-trigger"
                    data-permission-level={currentCanRun ? "L1" : "L0"}
                    data-permission-mode={currentPermissionMode ?? "inherit"}
                    data-effective-permission-mode={currentEffectivePermissionMode}
                    data-parent-readonly={parentIsReadOnly ? "true" : "false"}
                    className="nous-composer-pill sidechat-permission-pill"
                    disabled={togglingCanRun || parentIsNonOwnerLocked}
                    aria-label={
                      currentPermissionMode === null
                        ? `切换旁聊权限 (跟随主会话 · ${PERM_SHORT_LABELS[currentEffectivePermissionMode]})`
                        : `切换旁聊权限 (${PERM_SHORT_LABELS[currentEffectivePermissionMode]})`
                    }
                    title={
                      parentIsNonOwnerLocked
                        ? "只读 · 主会话为非 Owner 锁定只读，不可修改权限"
                        : currentPermissionMode === null
                          ? `跟随主会话 · 当前生效 ${PERM_SHORT_LABELS[currentEffectivePermissionMode]}`
                          : `${PERM_SHORT_LABELS[currentEffectivePermissionMode]}（受主会话权限上限 ${PERM_SHORT_LABELS[parentEffectivePermissionMode]} 约束）`
                    }
                  >
                    <Shield
                      size={13}
                      color={currentCanRun ? "var(--accent-teal)" : "var(--text-muted)"}
                      style={{ flexShrink: 0 }}
                    />
                    <span className="nous-composer-permission-label">
                      <span>
                        {currentPermissionMode === null
                          ? "跟随"
                          : PERM_SHORT_LABELS[currentEffectivePermissionMode]}
                      </span>
                      {currentPermissionMode === null && (
                        <span className="nous-composer-permission-desc sidechat-permission-desc">
                          {" "}
                          · {PERM_SHORT_LABELS[currentEffectivePermissionMode]}
                        </span>
                      )}
                    </span>
                    <ChevronDown size={12} className="nous-composer-pill-chevron" />
                  </button>
                </DropdownMenu.Trigger>
                <DropdownMenu.Portal>
                  <DropdownMenu.Content
                    data-testid="sidechat-permission-menu"
                    className="radix-menu"
                    side="top"
                    align="start"
                    sideOffset={6}
                  >
                    <DropdownMenu.Item
                      data-testid="sidechat-permission-option-inherit"
                      className="radix-menu-item"
                      disabled={parentIsNonOwnerLocked}
                      onSelect={() => void handleSetPermissionMode(null)}
                    >
                      <span>
                        跟随主会话 (Follow Parent · {PERM_SHORT_LABELS[parentEffectivePermissionMode]})
                      </span>
                      {currentPermissionMode === null && (
                        <Check size={12} color="var(--accent-primary)" />
                      )}
                    </DropdownMenu.Item>
                    {(
                      [
                        {
                          mode: "full_access" as const,
                          label: "Full Access · 完全访问",
                        },
                        {
                          mode: "auto_edit" as const,
                          label: "Auto Edit · 自动编辑，命令需确认",
                        },
                        {
                          mode: "ask" as const,
                          label: "Ask · 修改与命令均需确认",
                        },
                        {
                          mode: "read_only" as const,
                          label: "Read Only · 只读（禁止写文件与执行命令）",
                        },
                      ] as const
                    ).map(({ mode, label }) => {
                      const exceedsParent =
                        SESSION_PERMISSION_MODE_RANK[mode] >
                        SESSION_PERMISSION_MODE_RANK[parentEffectivePermissionMode];
                      const isDisabled = parentIsNonOwnerLocked || exceedsParent;
                      const isSelected = currentPermissionMode === mode;
                      return (
                        <DropdownMenu.Item
                          key={mode}
                          data-testid={`sidechat-permission-option-${mode}`}
                          disabled={isDisabled}
                          className="radix-menu-item"
                          style={isDisabled ? { opacity: 0.45, cursor: "not-allowed" } : undefined}
                          onSelect={() => {
                            if (!isDisabled) void handleSetPermissionMode(mode);
                          }}
                        >
                          <span>
                            {label}
                            {exceedsParent && (
                              <span style={{ fontSize: 10.5, color: "var(--text-muted)", marginLeft: 6 }}>
                                (超出主会话上限)
                              </span>
                            )}
                          </span>
                          {isSelected && <Check size={12} color="var(--accent-primary)" />}
                        </DropdownMenu.Item>
                      );
                    })}
                  </DropdownMenu.Content>
                </DropdownMenu.Portal>
              </DropdownMenu.Root>
            </div>

            <div className="sidechat-toolbar-right">
              <button
                type="button"
                data-testid="sidechat-voice-btn"
                data-listening={voice.isListening ? "true" : "false"}
                className="sidechat-toolbar-icon-btn"
                aria-label={voice.isListening ? "停止语音听写" : "语音听写"}
                aria-pressed={voice.isListening}
                title={voice.isListening ? "停止语音听写" : "语音听写"}
                onClick={() => voice.toggle()}
              >
                {voice.isListening ? <Mic size={13} color="var(--accent-primary)" /> : voice.isSupported ? <Mic size={13} /> : <MicOff size={12.5} />}
              </button>

              {isActiveSidechatStreaming ? (
                <>
                  {(inputText.trim().length > 0 || attachments.length > 0) && (
                    <button
                      type="button"
                      data-testid="sidechat-steer-btn"
                      className="sidechat-send-btn"
                      disabled={sending}
                      title="实时插话纠偏 (Alt+Enter)"
                      onClick={() => void handleSteerSidechat()}
                    >
                      <Zap size={11.5} />
                      <span>纠偏</span>
                    </button>
                  )}
                  <button
                    type="button"
                    data-testid="sidechat-stop-btn"
                    className="sidechat-stop-btn sidechat-stop-btn--icon"
                    aria-label="停止生成"
                    title="停止生成"
                    onClick={() => void handleStopGeneration()}
                  >
                    <Square size={10.5} fill="currentColor" strokeWidth={2} />
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  data-testid="sidechat-send-btn"
                  className="sidechat-send-btn sidechat-send-btn--circle"
                  aria-label="发送"
                  title={`发送 (${sendShortcutLabels.sendComboLabel} · ${sendShortcutLabels.newlineComboLabel} 换行)`}
                  disabled={sending || (!inputText.trim() && citations.length === 0 && attachments.length === 0)}
                  onClick={() => void sendQuestion()}
                >
                  {sending ? <Loader2 size={13.5} className="nous-spin" /> : <ArrowUp size={15} strokeWidth={2.25} />}
                </button>
              )}
            </div>
          </div>
        </div>
        </div>
      </div>

      {/* Prompt Template Variables Fill Dialog for SideChat */}
      <TemplateVariablesDialog
        template={activeTemplateForVars}
        onClose={() => {
          setActiveTemplateForVars(null);
          textareaRef.current?.focus();
        }}
        onInsert={(renderedText) => {
          setActiveTemplateForVars(null);
          insertSidechatTemplateBody(renderedText, templateInsertContext);
        }}
      />

      {/* SideChat Pending Image Lightbox Preview */}
      <Dialog.Root
        open={Boolean(lightboxImageUrl)}
        onOpenChange={(open) => {
          if (!open) setLightboxImageUrl(null);
        }}
      >
        <Dialog.Portal>
          <Dialog.Overlay className="nous-lightbox-overlay" />
          <Dialog.Content
            className="nous-lightbox-content"
            data-testid="sidechat-image-lightbox"
            aria-describedby={undefined}
            onClick={(e) => {
              if (e.target === e.currentTarget) setLightboxImageUrl(null);
            }}
          >
            {lightboxImageUrl && (
              <>
                <Dialog.Title style={{ position: "absolute", width: 1, height: 1, overflow: "hidden" }}>
                  图片预览 · {lightboxImageUrl.label}
                </Dialog.Title>
                <div className="nous-lightbox-stage">
                  <img
                    src={lightboxImageUrl.url}
                    alt={lightboxImageUrl.label}
                    className="nous-lightbox-img"
                  />
                </div>
                <div className="nous-lightbox-bar">
                  <span style={{ fontSize: 12 }}>{lightboxImageUrl.label}</span>
                  <button
                    type="button"
                    className="nous-lightbox-btn"
                    aria-label="关闭预览"
                    onClick={() => setLightboxImageUrl(null)}
                  >
                    <X size={14} />
                  </button>
                </div>
              </>
            )}
          </Dialog.Content>
        </Dialog.Portal>
      </Dialog.Root>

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
