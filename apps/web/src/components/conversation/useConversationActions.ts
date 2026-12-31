import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  answerDecision,
  bindSessionToWorkstream,
  buildWorkstreamPrefillFromSession,
  cancelBrowserTakeover,
  clearSessionPlan,
  deleteCronJob,
  dismissDecision,
  exportSessionToDownload,
  fetchSessionWakeups,
  forkSession,
  formatPermissionBadge,
  hubFetch,
  inferClientUploadMimeType,
  isAbortError,
  isCrossOriginHub,
  isSessionNonOwnerLocked,
  normalizePermissionCapability,
  refreshSessionTitleFromGoal,
  resolveSessionEffectivePermissionMode,
  triggerCronJobNow,
  updateSessionPermissionMode,
  uploadArtifact,
  type ApprovalDecision,
  type BotSummary,
  type CronJobRecord,
  type NodeSummary,
  type PermissionCapability,
  type ProviderCatalogEntry,
  type ProviderSlashCommand,
  type RolloverChainResponse,
  type SessionContextMode,
  type SessionExportFormat,
  type SessionPermissionMode,
  type SessionSummary,
  type SteerStrategy,
  type UploadArtifactProgress,
  type UploadedArtifactRef,
  type WorkstreamRecord,
} from "../../lib/api.js";
import {
  parseChannelMessage,
  parseChildReport,
  type CheckpointSummary,
  type ConversationTurn,
  type TurnSteerItem,
} from "../../lib/chat-stream.js";
import { isSyntheticSystemTurn } from "../../lib/system-turn-envelopes.js";
import {
  clearSessionComposerDraft,
  getSessionComposerDraft,
  isPreviewUrlRetainedInDrafts,
  setSessionComposerDraft,
  updateSessionDraftAttachment,
} from "../../lib/composer-drafts.js";
import {
  loadComposerSendShortcut,
  saveComposerSendShortcut,
  type ComposerSendShortcut,
} from "../../lib/ime.js";
import { copyTextToClipboard, formatShortcut } from "../../lib/platform.js";
import {
  artifactsToComposerAttachments,
  buildForkRequest,
  buildRollbackOnlyPlan,
  buildRollbackResendPlan,
  cancelRollbackEditMode,
  canForkSessionAtTurn,
  enterRollbackEditMode,
  executeRollbackAndResend,
  executeRollbackOnly,
  resolveRecalledTurnForRollback,
  type RollbackEditSession,
  type RollbackOnlyPlan,
  type RollbackSessionResponse,
} from "../../lib/rollback-ux.js";
import {
  getDesktopRuntimeInfo,
  readDroppedFileBase64,
  subscribeNativeDragHover,
  subscribeNativeFileDrop,
} from "../../lib/tauri-bridge.js";
import { useConfirm } from "../ConfirmDialog.js";
import type { InspectorTab } from "../RightInspector.js";
import {
  dispatchOpenSidechat,
  parseSidechatSlashCommand,
} from "../inspector/sidechat-helpers.js";
import {
  formatProviderShortBadge,
  reconcileEffortForProvider,
  useProviderModelCatalog,
} from "./useSessionNativeCapabilities.js";
import type {
  ModelGroupItem,
  ProviderModelGroup,
  UninstalledProviderItem,
} from "./ConversationComposer.js";
import {
  base64ToBlob,
  IMAGE_EXT_RE,
  PERMISSION_RANK,
  resolveActiveSessionWakeup,
  revokeAttachmentPreviewUrl,
  SLASH_COMMANDS,
  syncComposerTextareaHeight,
  VIDEO_EXT_RE,
  type InspectorOpenContext,
  type PendingAttachment,
} from "./helpers.js";

export const INSERT_COMPOSER_QUOTE_EVENT = "nous:insert-composer-quote";

export interface InsertComposerQuoteDetail {
  text: string;
  sessionId?: string | null;
}

export function dispatchInsertComposerQuote(text: string, sessionId?: string | null): void {
  const clean = text.trim();
  if (!clean || typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<InsertComposerQuoteDetail>(INSERT_COMPOSER_QUOTE_EVENT, {
      detail: { text: clean, sessionId: sessionId ?? null },
    }),
  );
}

/**
 * Pure guard for native Tauri drag-hover / file-drop scoping in Split View.
 * Only the focused pane may show the native drop overlay or attach dropped files.
 */
export function generateClientMessageId(): string {
  if (typeof globalThis.crypto?.randomUUID === "function") {
    return `cmsg_${globalThis.crypto.randomUUID()}`;
  }
  return `cmsg_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
}

export function shouldHandleNativeDropForPane(isFocusedPane: boolean): boolean {
  return Boolean(isFocusedPane);
}

export { resolveActiveSessionWakeup };

export interface AutoFocusComposerGuardParams {
  isMobileViewport: boolean;
  isFocusedPane: boolean;
  isViewingOlderSegment?: boolean;
  targetSessionId?: string | null;
  doc?: Pick<Document, "querySelector" | "activeElement" | "body" | "documentElement"> | null;
  win?: Pick<Window, "getSelection"> | null;
}

/**
 * Pure guard controlling desktop auto-focus of `ConversationComposer` on session switch/creation:
 * - Never fires on mobile viewports, unfocused Split View panes, or read-only older rollover segments.
 * - Never steals focus if a modal/dialog/command palette is open, if the user is editing a title/input/search,
 *   if focus is in another Split View pane's composer, or if the user has an active non-collapsed text selection.
 */
export function shouldAutoFocusComposer(params: AutoFocusComposerGuardParams): boolean {
  if (params.isMobileViewport) return false;
  if (!params.isFocusedPane) return false;
  if (params.isViewingOlderSegment) return false;

  const doc = params.doc !== undefined ? params.doc : typeof document !== "undefined" ? document : null;
  const win = params.win !== undefined ? params.win : typeof window !== "undefined" ? window : null;
  if (!doc) return false;

  if (
    typeof doc.querySelector === "function" &&
    doc.querySelector(
      '[role="dialog"][aria-modal="true"], [role="dialog"][data-state="open"], [role="alertdialog"][data-state="open"], .cmdk-overlay, .radix-content',
    )
  ) {
    return false;
  }

  const activeEl = doc.activeElement as HTMLElement | null;
  if (activeEl && activeEl !== doc.body && activeEl !== doc.documentElement) {
    const tag = activeEl.tagName?.toLowerCase();
    if (
      tag === "input" ||
      tag === "textarea" ||
      tag === "select" ||
      Boolean(activeEl.isContentEditable)
    ) {
      const activeComposerSessionId =
        typeof activeEl.getAttribute === "function"
          ? activeEl.getAttribute("data-composer-session-id")
          : null;
      const isSameTargetComposer =
        Boolean(params.targetSessionId) && activeComposerSessionId === params.targetSessionId;
      const isLegacyPrimaryComposer =
        !params.targetSessionId && activeEl.id === "turn-prompt-input";
      const isUnscopedPrimaryComposer =
        Boolean(params.targetSessionId) &&
        !activeComposerSessionId &&
        activeEl.id === "turn-prompt-input";
      if (!isSameTargetComposer && !isLegacyPrimaryComposer && !isUnscopedPrimaryComposer) {
        return false;
      }
    }
  }

  const selection = typeof win?.getSelection === "function" ? win.getSelection() : null;
  if (selection && !selection.isCollapsed && String(selection).trim().length > 0) {
    return false;
  }

  return true;
}

export type DirectTypedSlashAction =
  | { kind: "compact" }
  | { kind: "toggle_plan"; targetModeId?: string }
  | { kind: "set_mode"; modeId: string }
  | { kind: "new_session" }
  | { kind: "open_model_menu" }
  | { kind: "open_rename" }
  | { kind: "nous_slash"; command: string }
  | { kind: "send_immediate"; command: string };

/**
 * Resolves single-token direct-typed/pasted native slash commands (`/compact`, `/plan`,
 * `/clear`, `/model`, `/effort`, `/rename`, or provider-advertised immediate/remap/mode commands)
 * so dismissing the autocomplete popup or pasting a command still executes the native action
 * instead of sending literal slash text as a chat turn.
 */
export function resolveDirectTypedNativeSlashCommand(
  rawText: string,
  opts: {
    nativeCommands?: readonly ProviderSlashCommand[];
    supportsCompact?: boolean;
    hasPlanMode?: boolean;
  } = {},
): DirectTypedSlashAction | null {
  const trimmed = rawText.trim();
  if (!/^\/[a-z0-9_-]+$/i.test(trimmed)) return null;
  const cmdName = trimmed.slice(1).toLowerCase();
  const matched = opts.nativeCommands?.find(
    (c) => c.name.trim().replace(/^\//, "").toLowerCase() === cmdName,
  );

  if (matched) {
    if (matched.action === "mode_toggle") {
      return {
        kind: "toggle_plan",
        ...(matched.targetModeId ? { targetModeId: matched.targetModeId } : {}),
      };
    }
    if (matched.action === "immediate") {
      if (cmdName === "compact" || matched.semanticTags.includes("compact")) {
        return { kind: "compact" };
      }
      return { kind: "send_immediate", command: `/${matched.name.trim().replace(/^\//, "")}` };
    }
    if (matched.action === "nous_remap") {
      const target = (matched.remapTarget ?? "").trim().toLowerCase();
      if (target === "/model" || target === "/effort") return { kind: "open_model_menu" };
      if (target === "/rename") return { kind: "open_rename" };
      if (target === "/new") return { kind: "new_session" };
      if (target) return { kind: "nous_slash", command: target };
    }
  }

  if (cmdName === "compact") {
    return opts.supportsCompact === false ? null : { kind: "compact" };
  }
  if (cmdName === "plan") {
    return opts.hasPlanMode ? { kind: "toggle_plan" } : null;
  }
  if (cmdName === "clear") {
    return { kind: "new_session" };
  }
  if (cmdName === "model" || cmdName === "effort") {
    return { kind: "open_model_menu" };
  }
  if (cmdName === "rename") {
    return { kind: "open_rename" };
  }
  return null;
}

export function buildComposerModelGroups(params: {
  providerCatalog: readonly ProviderCatalogEntry[];
  sessionProvider: string;
  sessionModel: string;
  sessionNodeId?: string | null;
  botDefaultProvider?: string | null;
  botDefaultModel?: string | null;
  liveAvailableModels?: ReadonlyArray<{
    id: string;
    label: string;
    contextWindowTokens?: number;
    supportedEfforts?: readonly string[];
    supportsEffort?: boolean;
  }> | null;
  liveAvailableEfforts?: readonly string[] | null;
  liveSupportsEffort?: boolean;
}): {
  primary: ModelGroupItem[];
  others: ModelGroupItem[];
  byProvider: ProviderModelGroup[];
  uninstalledProviders: UninstalledProviderItem[];
} {
  const normalizeProv = (id?: string | null): string => {
    const t = (id ?? "").trim();
    return t === "claude-code-acp" ? "claude-acp" : t;
  };
  const normSessionProv = normalizeProv(params.sessionProvider);
  const normBotProv = normalizeProv(params.botDefaultProvider);

  const nodeId = params.sessionNodeId?.trim() || null;
  const hasAnyNodeMatch =
    Boolean(nodeId) &&
    params.providerCatalog.some((p) => p.availableOnNodes.includes(nodeId!));
  const filteredCatalog = hasAnyNodeMatch
    ? params.providerCatalog.filter((p) => p.availableOnNodes.includes(nodeId!))
    : [...params.providerCatalog];

  const matchingProvider =
    filteredCatalog.find((p) => normalizeProv(p.id) === normSessionProv) ??
    params.providerCatalog.find((p) => normalizeProv(p.id) === normSessionProv) ??
    filteredCatalog.find((p) => normBotProv && normalizeProv(p.id) === normBotProv);

  const currentProviderId = matchingProvider?.id ?? (params.sessionProvider || "default");
  const currentProviderLabel =
    matchingProvider?.label ?? formatProviderShortBadge(currentProviderId);

  const primary: ModelGroupItem[] = [];
  const primarySeen = new Set<string>();

  const pushPrimary = (item: {
    id: string;
    label: string;
    contextWindowTokens?: number;
    supportedEfforts?: readonly string[];
    supportsEffort?: boolean;
  }) => {
    if (!item.id || primarySeen.has(item.id)) return;
    primarySeen.add(item.id);
    primary.push({
      id: item.id,
      label: item.label || item.id,
      provider: currentProviderId,
      providerLabel: currentProviderLabel,
      ...(item.contextWindowTokens !== undefined
        ? { contextWindowTokens: item.contextWindowTokens }
        : {}),
      ...(item.supportedEfforts !== undefined
        ? { supportedEfforts: [...item.supportedEfforts] }
        : {}),
      ...(item.supportsEffort !== undefined ? { supportsEffort: item.supportsEffort } : {}),
    });
  };

  if (params.liveAvailableModels && params.liveAvailableModels.length > 0) {
    const metaMap = new Map<
      string,
      {
        contextWindowTokens?: number;
        supportedEfforts?: readonly string[];
        supportsEffort?: boolean;
      }
    >();
    for (const m of matchingProvider?.models ?? []) {
      metaMap.set(m.id, {
        ...(m.contextWindowTokens !== undefined ? { contextWindowTokens: m.contextWindowTokens } : {}),
        ...(m.supportedEfforts !== undefined ? { supportedEfforts: m.supportedEfforts } : {}),
        ...(m.supportsEffort !== undefined ? { supportsEffort: m.supportsEffort } : {}),
      });
    }
    for (const m of params.liveAvailableModels) {
      const catMeta = metaMap.get(m.id);
      pushPrimary({
        id: m.id,
        label: m.label,
        contextWindowTokens: m.contextWindowTokens ?? catMeta?.contextWindowTokens,
        supportedEfforts:
          m.supportedEfforts !== undefined ? m.supportedEfforts : catMeta?.supportedEfforts,
        supportsEffort:
          m.supportsEffort !== undefined ? m.supportsEffort : catMeta?.supportsEffort,
      });
    }
  } else if (matchingProvider) {
    for (const m of matchingProvider.models) {
      pushPrimary(m);
    }
  }

  if (params.sessionModel && !primarySeen.has(params.sessionModel)) {
    primarySeen.add(params.sessionModel);
    primary.unshift({
      id: params.sessionModel,
      label: params.sessionModel,
      provider: currentProviderId,
      providerLabel: currentProviderLabel,
    });
  }
  if (
    params.botDefaultModel &&
    (!normBotProv || normBotProv === normSessionProv) &&
    !primarySeen.has(params.botDefaultModel)
  ) {
    pushPrimary({ id: params.botDefaultModel, label: params.botDefaultModel });
  }

  const currentProviderSupportsEffort =
    params.liveSupportsEffort !== undefined
      ? params.liveSupportsEffort
      : matchingProvider?.supportsEffort;
  const currentProviderEfforts =
    currentProviderSupportsEffort === false
      ? undefined
      : params.liveAvailableEfforts && params.liveAvailableEfforts.length > 0
        ? [...params.liveAvailableEfforts]
        : matchingProvider?.availableEfforts && matchingProvider.availableEfforts.length > 0
          ? [...matchingProvider.availableEfforts]
          : undefined;

  const byProvider: ProviderModelGroup[] = [
    {
      providerId: currentProviderId,
      providerLabel: currentProviderLabel,
      isCurrent: true,
      models: primary,
      ...(currentProviderEfforts ? { availableEfforts: currentProviderEfforts } : {}),
      ...(currentProviderSupportsEffort !== undefined
        ? { supportsEffort: currentProviderSupportsEffort }
        : {}),
    },
  ];

  const others: ModelGroupItem[] = [];
  for (const p of filteredCatalog) {
    if (normalizeProv(p.id) === normalizeProv(currentProviderId)) continue;
    const provModels: ModelGroupItem[] = [];
    const seenInProv = new Set<string>();
    for (const m of p.models) {
      if (!m.id || seenInProv.has(m.id)) continue;
      seenInProv.add(m.id);
      const item: ModelGroupItem = {
        id: m.id,
        label: m.label || m.id,
        provider: p.id,
        providerLabel: p.label,
        ...(m.contextWindowTokens !== undefined
          ? { contextWindowTokens: m.contextWindowTokens }
          : {}),
        ...(m.supportedEfforts !== undefined
          ? { supportedEfforts: [...m.supportedEfforts] }
          : {}),
        ...(m.supportsEffort !== undefined ? { supportsEffort: m.supportsEffort } : {}),
      };
      provModels.push(item);
      others.push({
        ...item,
        label: `${item.label} (${p.label})`,
      });
    }
    if (provModels.length > 0) {
      byProvider.push({
        providerId: p.id,
        providerLabel: p.label,
        isCurrent: false,
        models: provModels,
        ...(p.availableEfforts && p.availableEfforts.length > 0
          ? { availableEfforts: [...p.availableEfforts] }
          : {}),
        ...(p.supportsEffort !== undefined ? { supportsEffort: p.supportsEffort } : {}),
      });
    }
  }

  const uninstalledProviders: UninstalledProviderItem[] = [];
  if (hasAnyNodeMatch && nodeId) {
    const seenUninstalled = new Set<string>();
    for (const p of params.providerCatalog) {
      const normId = normalizeProv(p.id);
      if (normId === normalizeProv(currentProviderId)) continue;
      if (p.availableOnNodes.includes(nodeId)) continue;
      if (seenUninstalled.has(normId)) continue;
      seenUninstalled.add(normId);
      uninstalledProviders.push({
        providerId: p.id,
        providerLabel: p.label,
        shortBadge: formatProviderShortBadge(p.id),
      });
    }
  }

  return { primary, others, byProvider, uninstalledProviders };
}

export interface UseConversationActionsParams {
  hubUrl: string;
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  bots: BotSummary[];
  effectiveCwd: string;
  isFocusedPane?: boolean;
  isMobileViewport?: boolean;
  isViewingOlderSegment?: boolean;
  isRunning: boolean;
  turns: ConversationTurn[];
  activeStreamSessionId: string;
  activeStreamSessionIdRef: MutableRefObject<string>;
  rolloverChainRef: MutableRefObject<RolloverChainResponse | null>;
  loadedEarlierRef: MutableRefObject<boolean>;
  userAtBottomRef: MutableRefObject<boolean>;
  lastProcessedLiveRolloverKeyRef: MutableRefObject<string>;
  setOptimisticMsg: Dispatch<
    SetStateAction<{ text: string; createdAt: number; clientMessageId?: string } | null>
  >;
  onUserSubmittedMessage: () => void;
  performSeamlessRolloverHandoff: (params: {
    fromSessionId: string;
    toSessionId: string;
    rolloverReason?: string | null;
    continuityBrief?: string | null;
    logicalLaneId?: string;
    generationIndex?: number;
    timestamp?: number;
    notifyParent: boolean;
  }) => void;
  onConsumeLiveRollover?: () => void;
  onOpenSession?: (sessionId: string) => void;
  onRefresh: () => void;
  onOpenInspector: (tab: InspectorTab, ctx?: InspectorOpenContext) => void;
  onCreateNewSessionForBot: (botId: string) => void;
  busySendMode?: "queue" | "steer";
  onEnqueueTurn?: (
    userPrompt: string,
    artifacts?: UploadedArtifactRef[],
  ) => Promise<{ dispatched?: boolean }>;
  /** Optional native provider capabilities & handlers for direct-typed slash commands. */
  nativeCommands?: readonly ProviderSlashCommand[];
  liveAvailableModels?: ReadonlyArray<{
    id: string;
    label: string;
    contextWindowTokens?: number;
    supportedEfforts?: readonly string[];
    supportsEffort?: boolean;
  }> | null;
  liveAvailableEfforts?: readonly string[] | null;
  liveSupportsEffort?: boolean;
  reconnectTick?: number;
  cronEventTick?: number;
  supportsCompact?: boolean;
  supportsSteer?: boolean;
  hasPlanMode?: boolean;
  onTriggerCompact?: () => void | Promise<void>;
  onTogglePlanMode?: (preferredTargetModeId?: string | null) => void | Promise<void>;
  onSetMode?: (modeId: string) => void | Promise<void>;
}

export function useConversationActions({
  hubUrl,
  session,
  bot,
  node,
  bots,
  effectiveCwd,
  isFocusedPane = true,
  isMobileViewport,
  isViewingOlderSegment = false,
  isRunning,
  turns,
  activeStreamSessionId,
  activeStreamSessionIdRef,
  rolloverChainRef,
  loadedEarlierRef,
  userAtBottomRef,
  lastProcessedLiveRolloverKeyRef,
  setOptimisticMsg,
  onUserSubmittedMessage,
  performSeamlessRolloverHandoff,
  onConsumeLiveRollover,
  onOpenSession,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
  busySendMode = "queue",
  onEnqueueTurn,
  nativeCommands,
  liveAvailableModels,
  liveAvailableEfforts,
  liveSupportsEffort,
  reconnectTick = 0,
  cronEventTick = 0,
  supportsCompact = false,
  supportsSteer = false,
  hasPlanMode = false,
  onTriggerCompact,
  onTogglePlanMode,
  onSetMode,
}: UseConversationActionsParams) {
  const confirm = useConfirm();
  const [cancellingTakeoverId, setCancellingTakeoverId] = useState<string | null>(null);
  const [busyDecisionId, setBusyDecisionId] = useState<string | null>(null);
  const [interruptingSteerId, setInterruptingSteerId] = useState<string | null>(null);

  const initialDraft = getSessionComposerDraft(activeStreamSessionId, hubUrl);
  const [prompt, setPromptState] = useState(() => initialDraft?.text ?? "");
  const [attachments, setAttachments] = useState<PendingAttachment[]>(
    () => initialDraft?.attachments ?? [],
  );
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const isFocusedPaneRef = useRef(isFocusedPane);
  isFocusedPaneRef.current = isFocusedPane;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());
  const inFlightUploadsRef = useRef<Map<string, Promise<PendingAttachment | null>>>(new Map());
  const uploadControllersRef = useRef<Map<string, AbortController>>(new Map());
  const lastDraftHydratedSessionRef = useRef<string>(activeStreamSessionId);
  const skipNextDraftSyncRef = useRef<boolean>(false);

  // Strip orphaned `uploading` items from initial draft restoration when no active upload exists
  const initialDraftSanitizedRef = useRef<boolean>(false);
  if (!initialDraftSanitizedRef.current) {
    initialDraftSanitizedRef.current = true;
    const sanitized = getSessionComposerDraft(activeStreamSessionId, hubUrl, {
      activeUploadIds: new Set(inFlightUploadsRef.current.keys()),
    });
    if (sanitized && sanitized.attachments.length !== attachments.length) {
      setAttachments(sanitized.attachments);
    }
  }

  const clearAllAttachments = useCallback((opts?: { revokeUrls?: boolean }) => {
    const shouldRevoke = opts?.revokeUrls !== false;
    for (const ctrl of uploadControllersRef.current.values()) {
      ctrl.abort();
    }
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

  const removeAttachmentById = useCallback((id: string) => {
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

  useEffect(() => {
    const urls = activeBlobUrlsRef.current;
    return () => {
      // Preserve blob URLs still retained in per-session draft store across session switches;
      // only revoke orphaned blob URLs not referenced by any active draft.
      for (const url of urls) {
        if (!isPreviewUrlRetainedInDrafts(url)) {
          revokeAttachmentPreviewUrl(url);
        }
      }
      urls.clear();
    };
  }, []);

  const isNonOwnerLocked = useMemo(
    () => isSessionNonOwnerLocked(session),
    [session.ownerLockedReadonly, session.source],
  );
  const [permissionMode, setPermissionModeState] = useState<SessionPermissionMode>(() =>
    resolveSessionEffectivePermissionMode(session, bot),
  );
  const permissionLevel: PermissionCapability =
    permissionMode === "read_only" ? "L0" : "L1";
  const setPermissionLevel = useCallback((next: PermissionCapability) => {
    setPermissionModeState((prev) =>
      next === "L0" ? "read_only" : prev === "read_only" ? "full_access" : prev,
    );
  }, []);
  const [sending, setSending] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title ?? "");
  const [refreshingTitle, setRefreshingTitle] = useState(false);
  const [sessionWakeups, setSessionWakeups] = useState<CronJobRecord[]>([]);
  const [wakeupActionBusy, setWakeupActionBusy] = useState(false);
  const [planDismissBusy, setPlanDismissBusy] = useState(false);
  const [customModelInput, setCustomModelInput] = useState(session.model);
  const { providerCatalog, refreshProviderCatalog } = useProviderModelCatalog(hubUrl, {
    reconnectTick,
  });
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rollingBackTurn, setRollingBackTurn] = useState<number | null>(null);
  const [dragHoverActive, setDragHoverActive] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);
  const [activeNativeCommand, setActiveNativeCommand] = useState<ProviderSlashCommand | null>(null);
  const activeNativeCommandRef = useRef<ProviderSlashCommand | null>(null);
  activeNativeCommandRef.current = activeNativeCommand;
  const [modelMenuOpenNonce, setModelMenuOpenNonce] = useState(0);

  // Workstream attachment dialog state (controlled Radix Dialog working cleanly on desktop & 390x844 mobile — FE-P1-2)
  const [workstreamModalOpen, setWorkstreamModalOpen] = useState(false);
  const [wsDraftId, setWsDraftId] = useState(session.workstreamId ?? "");
  const [wsDraftStageTag, setWsDraftStageTag] = useState(session.stageTag ?? "");
  const [wsDraftContextMode, setWsDraftContextMode] = useState<SessionContextMode>(
    session.contextMode ?? "standard",
  );
  const [wsIncludeSubtree, setWsIncludeSubtree] = useState(true);
  const [savingWsLink, setSavingWsLink] = useState(false);

  const openWorkstreamModal = useCallback(() => {
    setWsDraftId(session.workstreamId ?? "");
    setWsDraftStageTag(session.stageTag ?? "");
    setWsDraftContextMode(session.contextMode ?? "standard");
    setWsIncludeSubtree(true);
    setWorkstreamModalOpen(true);
  }, [session.workstreamId, session.stageTag, session.contextMode]);

  // Composer Rollback-Edit Mode state (stashes unsent draft + full editable attachments)
  const [editingTurn, setEditingTurn] = useState<{ turnIndex: number; text: string } | null>(null);
  const [rollbackEdit, setRollbackEdit] = useState<RollbackEditSession<PendingAttachment> | null>(
    null,
  );
  const rollbackEditRef = useRef<RollbackEditSession<PendingAttachment> | null>(null);
  rollbackEditRef.current = rollbackEdit;

  // Rollback-Only confirmation dialog state (with default-on composer backfill toggle)
  const [rollbackOnlyPlan, setRollbackOnlyPlan] = useState<RollbackOnlyPlan | null>(null);
  const [rollbackOnlyHasCheckpoint, setRollbackOnlyHasCheckpoint] = useState(false);
  const [rollbackBackfillChecked, setRollbackBackfillChecked] = useState(true);

  // Persisted send-shortcut preference ("enter" | "mod_enter")
  const [sendShortcut, setSendShortcutState] = useState<ComposerSendShortcut>(() =>
    loadComposerSendShortcut(),
  );
  const handleChangeSendShortcut = useCallback((next: ComposerSendShortcut) => {
    setSendShortcutState(next);
    saveComposerSendShortcut(next);
  }, []);

  // Non-destructive Session Fork dialog state
  const [forkModalOpen, setForkModalOpen] = useState(false);
  const [forkTargetTurn, setForkTargetTurn] = useState<number>(session.turnCount);
  const [forkTitleDraft, setForkTitleDraft] = useState("");
  const [forkCloneWorktree, setForkCloneWorktree] = useState(Boolean(session.worktreePath));
  const [forkBranchDraft, setForkBranchDraft] = useState("");
  const [forkIncludeUncommitted, setForkIncludeUncommitted] = useState(true);
  const [forking, setForking] = useState(false);

  const openForkModal = useCallback(
    (atTurn?: number) => {
      const targetTurn =
        typeof atTurn === "number" && Number.isInteger(atTurn) && atTurn >= 0
          ? Math.min(atTurn, session.turnCount)
          : session.turnCount;
      if (!canForkSessionAtTurn({ session, turnIndex: targetTurn })) return;
      setForkTargetTurn(targetTurn);
      setForkTitleDraft("");
      setForkCloneWorktree(Boolean(session.worktreePath));
      setForkBranchDraft("");
      setForkIncludeUncommitted(true);
      setForkModalOpen(true);
    },
    [session],
  );

  async function handleConfirmFork() {
    if (forking) return;
    setForking(true);
    try {
      const payload = buildForkRequest({
        atTurn: forkTargetTurn,
        title: forkTitleDraft,
        cloneWorktree: Boolean(session.worktreePath) && forkCloneWorktree,
        newBranch: forkBranchDraft,
        includeUncommitted: forkIncludeUncommitted,
      });
      const res = await forkSession(hubUrl, activeStreamSessionIdRef.current, payload);
      setForkModalOpen(false);
      toast.success(
        res.worktree
          ? `已无损分叉至新会话并克隆独立 Worktree (${res.worktree.branch})`
          : `已无损分叉至新会话（原会话保持不变）`,
      );
      onRefresh();
      onOpenSession?.(res.session.id);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "会话分叉失败");
    } finally {
      setForking(false);
    }
  }

  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const desktopPlatformRef = useRef<string | null>(null);

  const applyTextareaHeight = useCallback((el: HTMLTextAreaElement) => {
    syncComposerTextareaHeight(el);
  }, []);

  // Programmatic textarea value setter that avoids overwriting during normal typing (preserves macOS WKWebView Cmd+Z undo stack — P1-02)
  const setPromptProgrammatically = useCallback(
    (nextVal: string) => {
      setPromptState(nextVal);
      const el = textareaRef.current;
      if (el && el.value !== nextVal) {
        el.value = nextVal;
        applyTextareaHeight(el);
      }
    },
    [applyTextareaHeight],
  );

  // Hydrate initial uncontrolled textarea value on mount when restoring a persisted draft
  useEffect(() => {
    const el = textareaRef.current;
    if (el && promptRef.current && el.value !== promptRef.current) {
      el.value = promptRef.current;
      applyTextareaHeight(el);
    }
  }, [applyTextareaHeight]);

  // Switch per-session drafts seamlessly without revoking objectURLs (only revoke on remove/send/evict)
  useEffect(() => {
    const prevSessionId = lastDraftHydratedSessionRef.current;
    if (prevSessionId === activeStreamSessionId) return;
    if (!rollbackEditRef.current && prevSessionId) {
      setSessionComposerDraft(prevSessionId, {
        text: promptRef.current,
        attachments: attachmentsRef.current,
      });
    }
    lastDraftHydratedSessionRef.current = activeStreamSessionId;
    skipNextDraftSyncRef.current = true;
    const saved = getSessionComposerDraft(activeStreamSessionId, hubUrl, {
      activeUploadIds: new Set(inFlightUploadsRef.current.keys()),
    });
    setPromptProgrammatically(saved?.text ?? "");
    setAttachments(saved?.attachments ?? []);
    setActiveNativeCommand(null);
  }, [activeStreamSessionId, hubUrl, setPromptProgrammatically]);

  // Keep per-session draft store synced whenever prompt or attachments change (skip during rollback-edit or session switch commit)
  useEffect(() => {
    if (rollbackEditRef.current) return;
    if (skipNextDraftSyncRef.current) {
      skipNextDraftSyncRef.current = false;
      return;
    }
    if (lastDraftHydratedSessionRef.current !== activeStreamSessionId) return;
    setSessionComposerDraft(activeStreamSessionId, { text: prompt, attachments });
  }, [activeStreamSessionId, prompt, attachments]);

  const syncTextareaHeight = useCallback(() => {
    const el = textareaRef.current;
    if (!el) return;
    applyTextareaHeight(el);
  }, [applyTextareaHeight]);

  const focusComposerEnd = useCallback(() => {
    if (typeof window === "undefined") return;
    window.requestAnimationFrame(() => {
      const el = textareaRef.current;
      if (!el) return;
      el.focus();
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        // Ignore selection range errors on detached/unsupported elements
      }
    });
  }, []);

  // Desktop auto-focus composer at end of restored draft on session switch / creation (strictly guarded)
  const resolvedIsMobileViewport =
    typeof isMobileViewport === "boolean"
      ? isMobileViewport
      : typeof window !== "undefined" && window.innerWidth < 900;
  useEffect(() => {
    if (typeof window === "undefined") return;
    const rafId = window.requestAnimationFrame(() => {
      if (
        !shouldAutoFocusComposer({
          isMobileViewport: resolvedIsMobileViewport,
          isFocusedPane: isFocusedPaneRef.current,
          isViewingOlderSegment,
          targetSessionId: activeStreamSessionId,
        })
      ) {
        return;
      }
      const el = textareaRef.current;
      if (!el || el.disabled) return;
      el.focus({ preventScroll: true });
      const len = el.value.length;
      try {
        el.setSelectionRange(len, len);
      } catch {
        // Ignore selection range errors on detached/unsupported elements
      }
    });
    return () => window.cancelAnimationFrame(rafId);
  }, [activeStreamSessionId, resolvedIsMobileViewport, isViewingOlderSegment]);

  const revokeUnusedAttachmentUrls = useCallback(
    (items: readonly PendingAttachment[], keepIds?: ReadonlySet<string>) => {
      for (const att of items) {
        if (keepIds?.has(att.id)) continue;
        if (att.previewUrl) {
          activeBlobUrlsRef.current.delete(att.previewUrl);
          revokeAttachmentPreviewUrl(att.previewUrl);
        }
      }
    },
    [],
  );

  const resetRollbackEditState = useCallback(() => {
    const prev = rollbackEditRef.current;
    if (prev) {
      revokeUnusedAttachmentUrls(prev.stashedDraft.attachments);
    }
    setRollbackEdit(null);
    setEditingTurn(null);
    setRollbackOnlyPlan(null);
    setRollbackOnlyHasCheckpoint(false);
    setRollbackBackfillChecked(true);
  }, [revokeUnusedAttachmentUrls]);

  const startRollbackEdit = useCallback(
    (target: { turnIndex: number; text: string; artifacts?: UploadedArtifactRef[] }) => {
      if (isRunning || sending || rollingBackTurn !== null) return;
      const existing = rollbackEditRef.current;
      const currentAttachments = attachmentsRef.current;
      const res = enterRollbackEditMode<PendingAttachment>({
        currentDraft: { text: promptRef.current, attachments: currentAttachments },
        existingEdit: existing,
        targetTurnIndex: target.turnIndex,
        targetPrompt: target.text,
        targetArtifacts: target.artifacts ?? [],
        allTurnIndices: turns.map((t) => t.turnIndex),
        hubUrl,
      });
      if (existing) {
        // Switching rollback-edit target: revoke temporary blobs from previous edit session only
        const stashedIds = new Set(existing.stashedDraft.attachments.map((a) => a.id));
        revokeUnusedAttachmentUrls(currentAttachments, stashedIds);
      }
      setRollbackEdit(res.editSession);
      setEditingTurn({ turnIndex: target.turnIndex, text: target.text });
      setPromptProgrammatically(res.nextPrompt);
      setAttachments(res.nextAttachments);
      focusComposerEnd();
    },
    [
      isRunning,
      sending,
      rollingBackTurn,
      turns,
      hubUrl,
      revokeUnusedAttachmentUrls,
      setPromptProgrammatically,
      focusComposerEnd,
    ],
  );

  const cancelRollbackEdit = useCallback(() => {
    const active = rollbackEditRef.current;
    if (!active) return;
    const restored = cancelRollbackEditMode(active);
    const restoredIds = new Set(restored.attachments.map((a) => a.id));
    revokeUnusedAttachmentUrls(attachments, restoredIds);
    setRollbackEdit(null);
    setEditingTurn(null);
    setPromptProgrammatically(restored.text);
    setAttachments(restored.attachments);
    focusComposerEnd();
  }, [attachments, revokeUnusedAttachmentUrls, setPromptProgrammatically, focusComposerEnd]);

  // Cache desktop platform for smart cross-node drag-drop detection (P0-05)
  useEffect(() => {
    void getDesktopRuntimeInfo().then((info) => {
      desktopPlatformRef.current = info?.platform ?? null;
    });
  }, []);

  useEffect(() => {
    setTitleDraft(session.title ?? "");
    setCustomModelInput(session.model);
    setWsDraftId(session.workstreamId ?? "");
    setWsDraftStageTag(session.stageTag ?? "");
    setWsDraftContextMode(session.contextMode ?? "standard");
    setPermissionModeState(resolveSessionEffectivePermissionMode(session, bot));
  }, [
    session.id,
    session.title,
    session.model,
    session.workstreamId,
    session.stageTag,
    session.contextMode,
    session.permissionMode,
    session.ownerLockedReadonly,
    session.source,
    bot?.permissionMode,
    bot?.permissionPolicy,
    bot?.acpPermissionPolicy,
  ]);

  const handleChangePermissionMode = useCallback(
    async (next: SessionPermissionMode) => {
      if (isNonOwnerLocked) return;
      const prev = permissionMode;
      if (prev === next) return;
      setPermissionModeState(next);
      try {
        await updateSessionPermissionMode(hubUrl, activeStreamSessionIdRef.current, next);
        onRefresh();
      } catch (err) {
        setPermissionModeState(prev);
        toast.error(err instanceof Error ? err.message : "切换会话权限模式失败");
      }
    },
    [hubUrl, isNonOwnerLocked, onRefresh, permissionMode],
  );

  // Listen for Inspector File Preview `@path#Lstart-Lend` quote insertions scoped to active/focused pane
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onInsertQuote = (evt: Event) => {
      const detail = (evt as CustomEvent<InsertComposerQuoteDetail>).detail;
      const quote = detail?.text?.trim();
      if (!quote) return;
      const targetSid = detail?.sessionId?.trim() || null;
      const matchesPane = targetSid
        ? activeStreamSessionIdRef.current === targetSid
        : isFocusedPaneRef.current;
      if (!matchesPane) return;
      const prev = promptRef.current;
      const next = prev.trim().length > 0 ? `${prev.replace(/[ \t]+$/, "")} ${quote} ` : `${quote} `;
      setPromptProgrammatically(next);
      focusComposerEnd();
    };
    window.addEventListener(INSERT_COMPOSER_QUOTE_EVENT, onInsertQuote);
    return () => window.removeEventListener(INSERT_COMPOSER_QUOTE_EVENT, onInsertQuote);
  }, [activeStreamSessionIdRef, setPromptProgrammatically, focusComposerEnd]);

  // Native Tauri drag-hover overlay + smart cross-node/image/video upload with optimistic progress & abort (P0-05)
  // Strictly scoped to the focused pane in Split View so a native file drop NEVER double-attaches into both panes!
  useEffect(() => {
    if (!shouldHandleNativeDropForPane(isFocusedPane)) {
      setDragHoverActive(false);
      return;
    }
    const unsubHover = subscribeNativeDragHover((active) => {
      if (!shouldHandleNativeDropForPane(isFocusedPaneRef.current)) {
        setDragHoverActive(false);
        return;
      }
      setDragHoverActive(active);
    });
    const unsubDrop = subscribeNativeFileDrop((paths) => {
      if (!shouldHandleNativeDropForPane(isFocusedPaneRef.current)) {
        setDragHoverActive(false);
        return;
      }
      setDragHoverActive(false);
      void (async () => {
        const targetSessionId = activeStreamSessionIdRef.current;
        const desktopPlatform = desktopPlatformRef.current;
        const targetIsRemote =
          isCrossOriginHub(hubUrl) ||
          (Boolean(desktopPlatform) && Boolean(node?.platform) && desktopPlatform !== node?.platform);

        let uploadedCount = 0;
        let localPathCount = 0;

        for (let idx = 0; idx < paths.length; idx++) {
          const p = paths[idx]!;
          const filename = p.split(/[\\/]/).pop() || p;
          const isImage = IMAGE_EXT_RE.test(filename);
          const isVideo = VIDEO_EXT_RE.test(filename);
          if (isImage || isVideo || targetIsRemote) {
            const tempId = `drop_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
            const inferredMime = inferClientUploadMimeType(new Blob([]), filename);
            const controller = new AbortController();
            uploadControllersRef.current.set(tempId, controller);

            const initialChip: PendingAttachment = {
              id: tempId,
              kind: "artifact",
              label: filename,
              mimeType: inferredMime !== "application/octet-stream" ? inferredMime : undefined,
              status: "uploading",
              uploadStage: "reading",
              uploadProgressPct: 0,
              uploadedBytes: 0,
            };

            const patchChip = (updater: (item: PendingAttachment) => PendingAttachment) => {
              if (activeStreamSessionIdRef.current === targetSessionId) {
                setAttachments((prev) =>
                  prev.map((item) => (item.id === tempId ? updater(item) : item)),
                );
              } else {
                updateSessionDraftAttachment(targetSessionId, tempId, updater);
              }
            };

            const removeChip = () => {
              if (activeStreamSessionIdRef.current === targetSessionId) {
                setAttachments((prev) => prev.filter((item) => item.id !== tempId));
              } else {
                const draft = getSessionComposerDraft(targetSessionId, hubUrl);
                if (draft) {
                  setSessionComposerDraft(targetSessionId, {
                    text: draft.text,
                    attachments: draft.attachments.filter((item) => item.id !== tempId),
                  });
                }
              }
            };

            setAttachments((prev) => [...prev, initialChip]);

            const dropTask: Promise<PendingAttachment | null> = (async () => {
              try {
                const payload = await readDroppedFileBase64(p);
                if (controller.signal.aborted) return null;

                if (!payload) {
                  if (targetIsRemote) {
                    removeChip();
                    toast.warning(`无法自动上传 ${filename}（可能超过 20MB 限制或为目录）`);
                    return null;
                  }
                  const localAtt: PendingAttachment = {
                    id: tempId,
                    kind: "local_path",
                    label: filename,
                    localPath: p,
                    status: "ready",
                  };
                  patchChip(() => localAtt);
                  localPathCount += 1;
                  return localAtt;
                }

                const resolvedMime =
                  payload.mimeType && payload.mimeType !== "application/octet-stream"
                    ? payload.mimeType
                    : inferClientUploadMimeType(new Blob([]), payload.filename || filename);
                const blob = base64ToBlob(payload.base64, resolvedMime);
                const fileForRetry =
                  typeof File !== "undefined"
                    ? new File([blob], payload.filename || filename, { type: resolvedMime })
                    : undefined;
                const isImgPayload = resolvedMime.startsWith("image/") || isImage;
                const isVidPayload = resolvedMime.startsWith("video/") || isVideo;
                let previewUrl: string | undefined;
                if (
                  (isImgPayload || isVidPayload) &&
                  typeof URL !== "undefined" &&
                  typeof URL.createObjectURL === "function"
                ) {
                  previewUrl = URL.createObjectURL(blob);
                  activeBlobUrlsRef.current.add(previewUrl);
                } else if (isImgPayload) {
                  previewUrl = `data:${resolvedMime};base64,${payload.base64}`;
                }

                patchChip((item) => ({
                  ...item,
                  label: payload.filename || filename,
                  mimeType: resolvedMime,
                  byteSize: payload.byteSize,
                  previewUrl,
                  uploadStage: "uploading",
                  uploadProgressPct: 0,
                  uploadedBytes: 0,
                  file: fileForRetry,
                }));

                let lastProgressUpdateAt = 0;
                let lastReportedPct = -1;
                const uploaded = await uploadArtifact(hubUrl, fileForRetry ?? blob, {
                  filename: payload.filename || filename,
                  sessionId: targetSessionId,
                  signal: controller.signal,
                  onProgress: (prog: UploadArtifactProgress) => {
                    if (controller.signal.aborted) return;
                    const now = Date.now();
                    if (prog.percent < 100 && prog.percent === lastReportedPct && now - lastProgressUpdateAt < 100) {
                      return;
                    }
                    if (prog.percent < 100 && now - lastProgressUpdateAt < 90) {
                      return;
                    }
                    lastProgressUpdateAt = now;
                    lastReportedPct = prog.percent;
                    patchChip((item) =>
                      item.status === "uploading"
                        ? {
                            ...item,
                            uploadStage: "uploading",
                            uploadProgressPct: prog.percent,
                            uploadedBytes: prog.loaded,
                            byteSize: item.byteSize || prog.total || payload.byteSize,
                          }
                        : item,
                    );
                  },
                });

                if (controller.signal.aborted) return null;
                const readyAtt: PendingAttachment = {
                  id: tempId,
                  kind: "artifact",
                  label: payload.filename || filename,
                  mimeType: resolvedMime || uploaded.mime,
                  byteSize: payload.byteSize || uploaded.byteSize,
                  previewUrl,
                  artifact: uploaded,
                  status: "ready",
                  uploadStage: undefined,
                  uploadProgressPct: 100,
                  uploadedBytes: payload.byteSize || uploaded.byteSize,
                  errorMessage: undefined,
                  file: undefined,
                };
                patchChip((item) => ({ ...item, ...readyAtt }));
                uploadedCount += 1;
                return readyAtt;
              } catch (err) {
                if (controller.signal.aborted || isAbortError(err)) {
                  return null;
                }
                const message = err instanceof Error ? err.message : `上传 ${filename} 失败`;
                patchChip((item) => ({
                  ...item,
                  status: "error",
                  uploadStage: undefined,
                  uploadProgressPct: undefined,
                  uploadedBytes: undefined,
                  errorMessage: message,
                }));
                toast.error(message);
                return null;
              } finally {
                uploadControllersRef.current.delete(tempId);
                inFlightUploadsRef.current.delete(tempId);
              }
            })();

            inFlightUploadsRef.current.set(tempId, dropTask);
            await dropTask;
            continue;
          }

          setAttachments((prev) => [
            ...prev,
            {
              id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: "local_path",
              label: filename,
              localPath: p,
              status: "ready",
            },
          ]);
          localPathCount += 1;
        }

        if (uploadedCount > 0 && localPathCount > 0) {
          toast.success(`已上传 ${uploadedCount} 个附件并附加 ${localPathCount} 个本地路径`);
        } else if (uploadedCount > 0) {
          toast.success(`已上传 ${uploadedCount} 个拖放附件至 Hub`);
        } else if (localPathCount > 0) {
          toast.success(`已附加 ${localPathCount} 个本地文件路径`);
        }
      })();
    });

    return () => {
      unsubHover();
      unsubDrop();
    };
  }, [hubUrl, activeStreamSessionId, node?.platform, activeStreamSessionIdRef, isFocusedPane]);

  const modelGroups = useMemo(
    () =>
      buildComposerModelGroups({
        providerCatalog,
        sessionProvider: session.provider,
        sessionModel: session.model,
        sessionNodeId: session.nodeId,
        botDefaultProvider: bot?.defaultProvider,
        botDefaultModel: bot?.defaultModel,
        liveAvailableModels,
        liveAvailableEfforts,
        liveSupportsEffort,
      }),
    [
      providerCatalog,
      session.provider,
      session.model,
      session.nodeId,
      bot?.defaultProvider,
      bot?.defaultModel,
      liveAvailableModels,
      liveAvailableEfforts,
      liveSupportsEffort,
    ],
  );

  const startSingleFileUpload = useCallback(
    (
      tempId: string,
      file: File,
      targetSessionId: string,
      baseAttachment: PendingAttachment,
    ): Promise<PendingAttachment | null> => {
      const controller = new AbortController();
      uploadControllersRef.current.set(tempId, controller);

      let lastProgressUpdateAt = 0;
      let lastReportedPct = -1;
      const handleProgress = (prog: UploadArtifactProgress) => {
        if (controller.signal.aborted) return;
        const now = Date.now();
        if (prog.percent < 100 && prog.percent === lastReportedPct && now - lastProgressUpdateAt < 100) {
          return;
        }
        if (prog.percent < 100 && now - lastProgressUpdateAt < 90) {
          return;
        }
        lastProgressUpdateAt = now;
        lastReportedPct = prog.percent;
        const patch = (item: PendingAttachment): PendingAttachment =>
          item.status === "uploading"
            ? {
                ...item,
                uploadStage: "uploading",
                uploadProgressPct: prog.percent,
                uploadedBytes: prog.loaded,
                byteSize: item.byteSize || prog.total || file.size,
              }
            : item;
        if (activeStreamSessionIdRef.current === targetSessionId) {
          setAttachments((prev) => prev.map((item) => (item.id === tempId ? patch(item) : item)));
        } else {
          updateSessionDraftAttachment(targetSessionId, tempId, patch);
        }
      };

      const uploadPromise = uploadArtifact(hubUrl, file, {
        filename: file.name,
        sessionId: targetSessionId,
        onProgress: handleProgress,
        signal: controller.signal,
      })
        .then((uploaded): PendingAttachment | null => {
          if (controller.signal.aborted) return null;
          const resolvedMime = file.type || uploaded.mime;
          const readyAttachment: PendingAttachment = {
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
          if (activeStreamSessionIdRef.current === targetSessionId) {
            setAttachments((prev) =>
              prev.map((item) => (item.id === tempId ? { ...item, ...readyAttachment } : item)),
            );
          } else {
            updateSessionDraftAttachment(targetSessionId, tempId, (item) => ({
              ...item,
              ...readyAttachment,
            }));
          }
          return readyAttachment;
        })
        .catch((err): PendingAttachment | null => {
          if (controller.signal.aborted || isAbortError(err)) {
            return null;
          }
          const message = err instanceof Error ? err.message : "附件上传失败";
          const failedAttachment: PendingAttachment = {
            ...baseAttachment,
            id: tempId,
            status: "error",
            uploadStage: undefined,
            uploadProgressPct: undefined,
            uploadedBytes: undefined,
            errorMessage: message,
            file,
          };
          if (activeStreamSessionIdRef.current === targetSessionId) {
            setAttachments((prev) =>
              prev.map((item) => (item.id === tempId ? { ...item, ...failedAttachment } : item)),
            );
          } else {
            updateSessionDraftAttachment(targetSessionId, tempId, (item) => ({
              ...item,
              ...failedAttachment,
            }));
          }
          toast.error(message);
          return failedAttachment;
        })
        .finally(() => {
          uploadControllersRef.current.delete(tempId);
          inFlightUploadsRef.current.delete(tempId);
        });

      inFlightUploadsRef.current.set(tempId, uploadPromise);
      return uploadPromise;
    },
    [hubUrl, activeStreamSessionIdRef],
  );

  async function handleUploadFiles(files: FileList | File[]) {
    const list = Array.from(files);
    if (list.length === 0) return;
    const targetSessionId = activeStreamSessionIdRef.current;

    // Optimistic instant feedback (<10ms): create objectURLs & append uploading cards BEFORE network round-trip
    const created: Array<{ tempId: string; file: File; attachment: PendingAttachment }> = list.map(
      (file, idx) => {
        const tempId = `att_${Date.now()}_${idx}_${Math.random().toString(36).slice(2, 7)}`;
        const resolvedMime = inferClientUploadMimeType(file, file.name);
        const isImg = resolvedMime.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
        const isVid = resolvedMime.startsWith("video/") || VIDEO_EXT_RE.test(file.name);
        const previewUrl =
          (isImg || isVid) && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined;
        if (previewUrl) {
          activeBlobUrlsRef.current.add(previewUrl);
        }
        const attachment: PendingAttachment = {
          id: tempId,
          kind: "artifact",
          label: file.name || (isImg ? "粘贴的图片" : isVid ? "视频附件" : "附件"),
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
      },
    );

    setAttachments((prev) => [...prev, ...created.map((c) => c.attachment)]);

    // Upload all selected/pasted files concurrently in the background
    await Promise.allSettled(
      created.map((c) => startSingleFileUpload(c.tempId, c.file, targetSessionId, c.attachment)),
    );
  }

  const handleRetryAttachment = useCallback(
    (id: string) => {
      const target = attachmentsRef.current.find((a) => a.id === id);
      if (!target || !target.file) return;
      const targetSessionId = activeStreamSessionIdRef.current;
      const retrying: PendingAttachment = {
        ...target,
        status: "uploading",
        uploadStage: "uploading",
        uploadProgressPct: 0,
        uploadedBytes: 0,
        errorMessage: undefined,
      };
      setAttachments((prev) => prev.map((a) => (a.id === id ? retrying : a)));
      void startSingleFileUpload(id, target.file, targetSessionId, retrying);
    },
    [activeStreamSessionIdRef, startSingleFileUpload],
  );

  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>) {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void handleUploadFiles(files);
    }
  }

  async function handleSaveTitle() {
    setEditingTitle(false);
    const trimmed = titleDraft.trim();
    if (trimmed === (session.title ?? "")) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}`, {
        method: "PATCH",
        body: JSON.stringify({ title: trimmed || null }),
      });
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "重命名失败");
    }
  }

  async function handleSaveWorkstreamLink() {
    setSavingWsLink(true);
    const targetSessionId = activeStreamSessionIdRef.current;
    try {
      const nextWsId = wsDraftId.trim() || null;
      if (nextWsId) {
        const bindRes = await bindSessionToWorkstream(
          hubUrl,
          nextWsId,
          targetSessionId,
          wsIncludeSubtree,
        );
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            workstreamId: nextWsId,
            stageTag: wsDraftStageTag.trim() || null,
            contextMode: wsDraftContextMode,
          }),
        });
        setWorkstreamModalOpen(false);
        const boundCount = bindRes.updatedSessionIds?.length ?? 1;
        toast.success(
          wsIncludeSubtree && boundCount > 1
            ? `已将当前会话及 ${boundCount - 1} 个子会话归入需求`
            : "已更新会话所属需求",
        );
      } else {
        await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}`, {
          method: "PATCH",
          body: JSON.stringify({
            workstreamId: null,
            stageTag: null,
            contextMode: wsDraftContextMode,
          }),
        });
        setWorkstreamModalOpen(false);
        toast.success("已移出需求（恢复为临时对话）");
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "更新需求归属失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleDetachWorkstream() {
    setSavingWsLink(true);
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}`, {
        method: "PATCH",
        body: JSON.stringify({
          workstreamId: null,
          stageTag: null,
          contextMode: "standard",
        }),
      });
      setWsDraftId("");
      setWsDraftStageTag("");
      setWsDraftContextMode("standard");
      setWorkstreamModalOpen(false);
      toast.success("已移出当前需求");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "移出需求失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  async function handleSwitchModel(nextModel: string, nextEffort?: string, nextProvider?: string) {
    const m = nextModel.trim();
    if (!m) return;
    const targetProvider = (nextProvider ?? session.provider).trim() || session.provider;
    const normProv = (id: string) => (id === "claude-code-acp" ? "claude-acp" : id);
    const providerChanged = normProv(targetProvider) !== normProv(session.provider);
    const modelChanged = m !== session.model;

    // Look up target model's discovered supportedEfforts -> target provider's availableEfforts
    const targetGroup = modelGroups.byProvider.find(
      (g) => normProv(g.providerId) === normProv(targetProvider),
    );
    const targetModelMeta = targetGroup?.models.find((item) => item.id === m);
    const targetCatalogEntry = providerCatalog.find(
      (p) => normProv(p.id) === normProv(targetProvider),
    );
    const targetAdvertisedEfforts =
      targetModelMeta?.supportedEfforts !== undefined
        ? targetModelMeta.supportedEfforts
        : targetGroup?.availableEfforts ?? targetCatalogEntry?.availableEfforts;

    const requestedEffort = nextEffort ?? session.effort;
    const targetEffort =
      providerChanged || modelChanged
        ? reconcileEffortForProvider(requestedEffort, targetProvider, targetAdvertisedEfforts)
        : nextEffort !== undefined
          ? nextEffort
          : session.effort;
    const targetSupportsEffort =
      targetModelMeta?.supportsEffort !== undefined
        ? targetModelMeta.supportsEffort
        : targetModelMeta?.supportedEfforts !== undefined
          ? targetModelMeta.supportedEfforts.length > 0
          : (targetGroup?.supportsEffort ?? targetCatalogEntry?.supportsEffort) !== false;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/switch-model`, {
        method: "POST",
        body: JSON.stringify({
          provider: targetProvider,
          model: m,
          effort: targetEffort,
        }),
      });
      const effortSuffix = targetSupportsEffort ? ` (${targetEffort})` : "";
      if (providerChanged) {
        toast.success(
          `已切换至 ${formatProviderShortBadge(targetProvider)} · ${m}${effortSuffix}，下轮自动执行跨 Provider 上下文交接`,
        );
      } else {
        toast.success(`已切换模型为 ${m}${effortSuffix}`);
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "模型切换失败");
    }
  }

  const executeSlashCommand = useCallback(
    (cmd: string): boolean => {
      const sideCmd = parseSidechatSlashCommand(cmd);
      if (sideCmd) {
        if (session.edgeKind === "sidechat") {
          toast.error("旁聊里不能再开旁聊");
          return true;
        }
        setPromptProgrammatically("");
        onOpenInspector("sidechat");
        dispatchOpenSidechat({
          parentSessionId: activeStreamSessionIdRef.current,
          prompt: sideCmd.question,
          autoSubmit: sideCmd.question.length > 0,
          newTab: true,
          focusComposer: true,
        });
        return true;
      }
      const clean = cmd.trim().toLowerCase();
      if (clean === "/new" && bot) {
        setPromptProgrammatically("");
        onCreateNewSessionForBot(bot.id);
        return true;
      }
      if (clean === "/diff") {
        setPromptProgrammatically("");
        onOpenInspector("diff");
        return true;
      }
      if (clean === "/files" || clean === "/file") {
        setPromptProgrammatically("");
        onOpenInspector("files");
        return true;
      }
      if (clean === "/info") {
        setPromptProgrammatically("");
        onOpenInspector("info");
        return true;
      }
      return false;
    },
    [bot, onCreateNewSessionForBot, onOpenInspector, session.edgeKind, setPromptProgrammatically],
  );

  async function sendTurnPrompt(textToSend: string, artifactRefs: UploadedArtifactRef[] = []) {
    const targetSessionId = activeStreamSessionIdRef.current;
    const clientMessageId = generateClientMessageId();
    setOptimisticMsg({ text: textToSend, createdAt: Date.now(), clientMessageId });
    userAtBottomRef.current = true;
    onUserSubmittedMessage();
    const res = await hubFetch<{
      sessionId?: string;
      rolledOverFrom?: string;
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      turnIndex?: number;
      runId?: string;
      clientMessageId?: string;
    }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/turns`, {
      method: "POST",
      headers: {
        "x-caller-id": "nous-cockpit",
        "idempotency-key": clientMessageId,
      },
      body: JSON.stringify({
        userPrompt: textToSend,
        clientMessageId,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        permissionMode: isNonOwnerLocked ? "read_only" : permissionMode,
        permissionLevel: isNonOwnerLocked || permissionMode === "read_only" ? "L0" : "L1",
        ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
      }),
    });
    if (res?.sessionId && res.sessionId !== targetSessionId) {
      const fromId = res.rolledOverFrom || targetSessionId;
      lastProcessedLiveRolloverKeyRef.current = `${fromId}->${res.sessionId}`;
      onConsumeLiveRollover?.();
      toast.info("上下文已达滚新阈值，已原地无感续接新章节");
      performSeamlessRolloverHandoff({
        fromSessionId: fromId,
        toSessionId: res.sessionId,
        rolloverReason: res.rolloverReason ?? null,
        continuityBrief: res.continuityBrief ?? null,
        logicalLaneId: session.logicalLaneId ?? rolloverChainRef.current?.logicalLaneId ?? undefined,
        timestamp: Date.now(),
        notifyParent: true,
      });
      return;
    }
    onRefresh();
  }

  async function handleQuickReply(optionText: string) {
    const clean = optionText.trim();
    if (!clean || sending || isRunning) return;
    setSending(true);
    try {
      await sendTurnPrompt(clean);
    } catch (err) {
      setOptimisticMsg(null);
      toast.error(err instanceof Error ? err.message : "快捷回复发送失败");
    } finally {
      setSending(false);
    }
  }

  async function handleSendImmediateCommand(rawCommand: string) {
    const clean = rawCommand.trim();
    if (!clean || sending || isRunning) return;
    setSending(true);
    try {
      await sendTurnPrompt(clean);
    } catch (err) {
      setOptimisticMsg(null);
      toast.error(err instanceof Error ? err.message : `执行 ${clean} 失败`);
    } finally {
      setSending(false);
    }
  }

  async function handleSendOrSteer(opts?: {
    forceSteer?: boolean;
    forceQueue?: boolean;
    strategy?: SteerStrategy;
  }) {
    const rawText = prompt.trim();
    const pendingNativeCmd = activeNativeCommandRef.current;
    const effectivePromptText = pendingNativeCmd
      ? rawText
        ? `/${pendingNativeCmd.name.trim().replace(/^\//, "")} ${rawText}`
        : `/${pendingNativeCmd.name.trim().replace(/^\//, "")}`
      : rawText;
    const targetSessionId = activeStreamSessionIdRef.current;
    let currentAttachments = attachmentsRef.current;

    if (!effectivePromptText && currentAttachments.length === 0) return;
    if (!pendingNativeCmd && currentAttachments.length === 0) {
      if (executeSlashCommand(rawText)) return;
      const directNative = resolveDirectTypedNativeSlashCommand(rawText, {
        nativeCommands,
        supportsCompact,
        hasPlanMode,
      });
      if (directNative) {
        setPromptProgrammatically("");
        if (directNative.kind === "compact") {
          if (onTriggerCompact) {
            void onTriggerCompact();
            return;
          }
        } else if (directNative.kind === "toggle_plan") {
          if (onTogglePlanMode) {
            void onTogglePlanMode(directNative.targetModeId);
            return;
          }
          if (directNative.targetModeId && onSetMode) {
            void onSetMode(directNative.targetModeId);
            return;
          }
        } else if (directNative.kind === "set_mode") {
          if (onSetMode) {
            void onSetMode(directNative.modeId);
            return;
          }
        } else if (directNative.kind === "new_session") {
          if (bot) {
            onCreateNewSessionForBot(bot.id);
            return;
          }
        } else if (directNative.kind === "open_model_menu") {
          setModelMenuOpenNonce((n) => n + 1);
          return;
        } else if (directNative.kind === "open_rename") {
          setEditingTitle(true);
          return;
        } else if (directNative.kind === "nous_slash") {
          if (executeSlashCommand(directNative.command)) return;
        } else if (directNative.kind === "send_immediate") {
          void handleSendImmediateCommand(directNative.command);
          return;
        }
        // Fallback if handler was unavailable: restore prompt text and continue normally
        setPromptProgrammatically(rawText);
      }
    }

    // Seamlessly await any in-flight optimistic attachment uploads before submitting the turn
    const uploadingIds = currentAttachments
      .filter((a) => a.status === "uploading")
      .map((a) => a.id);
    if (uploadingIds.length > 0) {
      setSending(true);
      try {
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
        currentAttachments = attachmentsRef.current.map((a) => settledMap.get(a.id) ?? a);
      } finally {
        setSending(false);
      }
    }

    const failedCount = currentAttachments.filter((a) => a.status === "error").length;
    if (failedCount > 0) {
      toast.error(`有 ${failedCount} 个附件上传失败，请点击重试或移除后再发送`);
      return;
    }

    const localPaths = currentAttachments
      .filter((a) => a.kind === "local_path" && a.localPath)
      .map((a) => a.localPath!);
    const artifactRefs = currentAttachments
      .filter((a) => a.kind === "artifact" && a.artifact)
      .map((a) => a.artifact!);

    if (!effectivePromptText && localPaths.length === 0 && artifactRefs.length === 0) return;

    const composedText =
      localPaths.length > 0
        ? [effectivePromptText, ...localPaths.map((p) => `[本地文件] ${p}`)].filter(Boolean).join("\n")
        : effectivePromptText || "请查看附加的文件/截图。";

    if (rollbackEditRef.current) {
      await handleRollbackAndResend(
        rollbackEditRef.current.turnIndex,
        composedText,
        "编辑重发",
        artifactRefs,
      );
      return;
    }

    const snapshotAttachments = [...currentAttachments];
    let clearedOptimistically = false;
    setSending(true);
    try {
      const shouldQueue =
        isRunning &&
        Boolean(onEnqueueTurn) &&
        !opts?.forceSteer &&
        (Boolean(opts?.forceQueue) || busySendMode === "queue");
      if (shouldQueue && onEnqueueTurn) {
        const queuedRes = await onEnqueueTurn(
          composedText,
          artifactRefs.length > 0 ? artifactRefs : undefined,
        );
        setPromptProgrammatically("");
        setActiveNativeCommand(null);
        clearAllAttachments({ revokeUrls: true });
        clearSessionComposerDraft(targetSessionId, { revokeUrls: true });
        if (queuedRes.dispatched) {
          onUserSubmittedMessage();
          toast.success("前轮刚结束，已自动发出该条指令");
        } else {
          toast.success(
            artifactRefs.length > 0
              ? `已加入待发队列（附带 ${artifactRefs.length} 个附件，本轮完成后自动执行）`
              : "已加入待发队列（本轮完成后自动执行）",
          );
        }
        return;
      }

      if (isRunning) {
        onUserSubmittedMessage();
        const effectiveStrategy: SteerStrategy =
          opts?.strategy ?? (supportsSteer ? "auto" : "interrupt");
        const res = await hubFetch<{ ok: boolean; mode?: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/steer`,
          {
            method: "POST",
            body: JSON.stringify({
              text: composedText,
              strategy: effectiveStrategy,
              ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
            }),
          },
        );
        if (res.ok) {
          setPromptProgrammatically("");
          setActiveNativeCommand(null);
          clearAllAttachments({ revokeUrls: true });
          clearSessionComposerDraft(targetSessionId, { revokeUrls: true });
          onUserSubmittedMessage();
          const attachNote =
            artifactRefs.length > 0 ? `（附带 ${artifactRefs.length} 个附件）` : "";
          toast.success(
            res.mode === "cancel_redirect"
              ? `已打断当前步骤并立即纠偏${attachNote}（保留上下文）`
              : res.mode === "prompt_followup"
                ? `已提交纠偏指令${attachNote}（将于本轮结束后生效）`
                : artifactRefs.length > 0
                  ? `已发送运行中实时纠偏指令（附带 ${artifactRefs.length} 个附件）`
                  : "已发送运行中实时纠偏指令 (Live Steer)",
          );
          onRefresh();
          return;
        }
      }

      clearedOptimistically = true;
      setPromptProgrammatically("");
      setActiveNativeCommand(null);
      // Defer blob: URL revocation until sendTurnPrompt succeeds so failure can restore previews cleanly
      clearAllAttachments({ revokeUrls: false });
      clearSessionComposerDraft(targetSessionId, { revokeUrls: false });
      await sendTurnPrompt(composedText, artifactRefs);
      revokeUnusedAttachmentUrls(snapshotAttachments);
    } catch (err) {
      setOptimisticMsg(null);
      if (clearedOptimistically) {
        setPromptProgrammatically(rawText);
        if (pendingNativeCmd) setActiveNativeCommand(pendingNativeCmd);
        if (snapshotAttachments.length > 0) {
          setAttachments(snapshotAttachments);
        }
        setSessionComposerDraft(targetSessionId, {
          text: rawText,
          attachments: snapshotAttachments,
        });
      }
      toast.error(err instanceof Error ? err.message : "发送失败");
    } finally {
      setSending(false);
    }
  }

  async function handleInterruptQueuedSteer(steer: TurnSteerItem) {
    const key = steer.steerId ?? steer.eventId;
    if (interruptingSteerId === key) return;
    setInterruptingSteerId(key);
    try {
      const res = await hubFetch<{ ok: boolean; mode?: string }>(
        hubUrl,
        `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/steer`,
        {
          method: "POST",
          body: JSON.stringify({
            ...(steer.steerId ? { steerId: steer.steerId } : {}),
            text: steer.text,
            ...(steer.artifacts && steer.artifacts.length > 0
              ? { artifacts: steer.artifacts }
              : {}),
            strategy: "interrupt",
          }),
        },
      );
      if (res.ok) {
        toast.success("已打断当前步骤，正在立即执行该纠偏指令");
      } else {
        toast.warning("当前步骤已结束或该纠偏已生效");
      }
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "立即打断执行失败");
    } finally {
      setInterruptingSteerId(null);
    }
  }

  async function handleCancel() {
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/cancel`, {
        method: "POST",
        body: JSON.stringify({ reason: "cockpit_user_cancelled" }),
      });
      toast.info("已中止当前执行");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消失败");
    }
  }

  async function handleResolveApproval(
    approvalId: string,
    decision: ApprovalDecision,
  ) {
    try {
      await hubFetch(hubUrl, `/api/v1/approvals/${encodeURIComponent(approvalId)}/resolve`, {
        method: "POST",
        body: JSON.stringify({
          sessionId: activeStreamSessionIdRef.current,
          decision,
          resolvedBy: "owner-cockpit",
        }),
      });
      toast.success(
        decision === "reject"
          ? "已拒绝该操作"
          : decision === "allow_session"
            ? "已批准（本会话生效）"
            : "已批准（仅本次）",
      );
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "审批处理失败");
    }
  }

  async function handleCancelTakeover(takeoverId: string) {
    setCancellingTakeoverId(takeoverId);
    try {
      await cancelBrowserTakeover(hubUrl, takeoverId, { reason: "cockpit_conversation_cancelled" });
      toast.info("已取消浏览器人工接管请求");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消接管失败");
    } finally {
      setCancellingTakeoverId(null);
    }
  }

  async function handleAnswerDecision(
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) {
    setBusyDecisionId(decisionId);
    try {
      const res = await answerDecision(hubUrl, decisionId, {
        ...payload,
        answeredBy: "owner-cockpit",
      });
      toast.success(res.resumed ? "已提交决策，Bot 正在恢复执行" : "已提交决策");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交决策失败");
    } finally {
      setBusyDecisionId(null);
    }
  }

  async function handleDismissDecision(decisionId: string) {
    setBusyDecisionId(decisionId);
    try {
      await dismissDecision(hubUrl, decisionId, { dismissedBy: "owner-cockpit" });
      toast.info("已忽略此决策卡片");
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "忽略决策失败");
    } finally {
      setBusyDecisionId(null);
    }
  }

  // Rollback-Only from checkpoint bar ("从此轮回滚") or turn action ("仅回退")
  // Opens controlled Radix Dialog with default-checked "同时将撤回消息回填至输入框" option
  function openRollbackOnlyFromCheckpoint(cp: CheckpointSummary) {
    if (isRunning || sending || rollingBackTurn !== null) return;
    const recalledTurn = resolveRecalledTurnForRollback(turns, cp.turnIndex, (raw) =>
      parseChannelMessage(raw).body,
    );
    const plan = buildRollbackOnlyPlan({
      targetTurnIndex: cp.turnIndex,
      worktreePath: session.worktreePath,
      checkpoint: cp,
      recalledTurn,
      sessionStatus: session.status,
    });
    setRollbackOnlyPlan(plan);
    setRollbackOnlyHasCheckpoint(true);
    setRollbackBackfillChecked(Boolean(recalledTurn));
  }

  function openRollbackOnlyFromTurn(turnIndex: number) {
    if (isRunning || sending || rollingBackTurn !== null) return;
    const targetTurnIndex = Math.max(0, turnIndex - 1);
    const prevTurn = turns.find((t) => t.turnIndex === targetTurnIndex);
    const recalledTurn = resolveRecalledTurnForRollback(turns, targetTurnIndex, (raw) =>
      parseChannelMessage(raw).body,
    );
    const plan = buildRollbackOnlyPlan({
      targetTurnIndex,
      worktreePath: session.worktreePath,
      targetCheckpointRefName: prevTurn?.checkpoint?.refName,
      recalledTurn,
      sessionStatus: session.status,
    });
    setRollbackOnlyPlan(plan);
    setRollbackOnlyHasCheckpoint(false);
    setRollbackBackfillChecked(Boolean(recalledTurn));
  }

  async function handleConfirmRollbackOnly() {
    if (!rollbackOnlyPlan || isRunning || sending || rollingBackTurn !== null) return;
    const plan = rollbackOnlyPlan;
    const shouldBackfill = rollbackBackfillChecked && Boolean(plan.recalledTurn);
    const hasCheckpoint = rollbackOnlyHasCheckpoint;
    setRollingBackTurn(plan.targetTurnIndex);
    try {
      await executeRollbackOnly({
        targetTurnIndex: plan.targetTurnIndex,
        backfillToComposer: shouldBackfill,
        recalledTurn: plan.recalledTurn,
        hasCheckpoint,
        performRollback: () =>
          hubFetch<RollbackSessionResponse>(
            hubUrl,
            `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/rollback`,
            {
              method: "POST",
              body: JSON.stringify(plan.payload),
            },
          ),
        onRollbackSucceeded: () => {
          loadedEarlierRef.current = false;
          resetRollbackEditState();
          onRefresh();
        },
        onBackfillComposer: (recalled) => {
          clearAllAttachments();
          setPromptProgrammatically(recalled.text);
          if (recalled.artifacts.length > 0) {
            setAttachments(
              artifactsToComposerAttachments(
                recalled.artifacts,
                hubUrl,
                `recalled_t${recalled.turnIndex}`,
              ) as PendingAttachment[],
            );
          }
          focusComposerEnd();
        },
        onSuccessToast: (message) => toast.success(message),
        onErrorToast: (message) => toast.error(message),
      });
    } finally {
      setRollingBackTurn(null);
    }
  }

  async function handleInlineRollback(cp: CheckpointSummary) {
    openRollbackOnlyFromCheckpoint(cp);
  }

  // True "Edit from Here" and "Retry" — rolls back to turnIndex - 1 (worktree-aware 3-way confirm, partial-failure recovery & attachment preservation)
  async function handleRollbackAndResend(
    turnIndex: number,
    nextPrompt: string,
    actionLabel: string,
    artifacts?: UploadedArtifactRef[],
  ) {
    const cleanPrompt = nextPrompt.trim();
    if (!cleanPrompt || isRunning || sending || rollingBackTurn !== null) return;

    const targetTurnIndex = Math.max(0, turnIndex - 1);
    const prevTurn = turns.find((t) => t.turnIndex === targetTurnIndex);
    const plan = buildRollbackResendPlan({
      turnIndex,
      nextPrompt: cleanPrompt,
      actionLabel,
      worktreePath: session.worktreePath,
      prevTurnCheckpointRefName: prevTurn?.checkpoint?.refName,
      sessionStatus: session.status,
    });

    const ok = await confirm(plan.confirm);
    if (!ok) return;

    const wasComposerRollbackEdit = Boolean(rollbackEditRef.current);
    setSending(true);
    try {
      await executeRollbackAndResend({
        targetTurnIndex: plan.targetTurnIndex,
        cleanPrompt,
        actionLabel,
        artifacts,
        performRollback: () =>
          hubFetch<RollbackSessionResponse>(
            hubUrl,
            `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/rollback`,
            {
              method: "POST",
              body: JSON.stringify(plan.payload),
            },
          ),
        sendPrompt: (promptText, artifactRefs) => sendTurnPrompt(promptText, artifactRefs),
        onRollbackSucceeded: () => {
          const prevEdit = rollbackEditRef.current;
          if (prevEdit) {
            revokeUnusedAttachmentUrls(prevEdit.stashedDraft.attachments);
          }
          setRollbackEdit(null);
          setEditingTurn(null);
          if (wasComposerRollbackEdit) {
            setPromptProgrammatically("");
            clearAllAttachments();
          }
          loadedEarlierRef.current = false;
        },
        onResendFailedAfterRollback: (draftPrompt, draftArtifacts) => {
          setOptimisticMsg(null);
          loadedEarlierRef.current = false;
          onRefresh();
          setPromptProgrammatically(draftPrompt);
          if (draftArtifacts.length > 0) {
            setAttachments((prev) => {
              const existingIds = new Set(
                prev
                  .filter((a) => a.kind === "artifact" && a.artifact)
                  .map((a) => a.artifact!.artifactId),
              );
              const restored = artifactsToComposerAttachments(
                draftArtifacts.filter((art) => !existingIds.has(art.artifactId)),
                hubUrl,
                `retry_${Date.now()}`,
              ) as PendingAttachment[];
              return restored.length > 0 ? [...prev, ...restored] : prev;
            });
          }
        },
        onSuccessToast: (message) => toast.success(message),
        onErrorToast: (message) => toast.error(message),
      });
    } finally {
      setSending(false);
    }
  }

  async function handleCopyText(key: string, text: string) {
    const ok = await copyTextToClipboard(text);
    if (ok) {
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey(null), 1500);
    } else {
      toast.error("复制失败");
    }
  }

  const matchedSlashCommands = useMemo(() => {
    if (!prompt.startsWith("/") || prompt.includes(" ") || prompt.length >= 16) return [];
    const lower = prompt.toLowerCase();
    return SLASH_COMMANDS.filter((item) => item.cmd.startsWith(lower));
  }, [prompt]);
  const showSlashHints = matchedSlashCommands.length > 0;

  useEffect(() => {
    setSlashActiveIdx(0);
  }, [prompt]);

  const lastWakeupCronTickRef = useRef<number>(cronEventTick);
  useEffect(() => {
    const cronTickChanged = cronEventTick !== lastWakeupCronTickRef.current;
    lastWakeupCronTickRef.current = cronEventTick;
    const shouldFetchWakeups =
      (session.pendingWakeupsCount ?? 0) > 0 || session.derivedState === "waiting_wakeup";
    if (!shouldFetchWakeups && !cronTickChanged) {
      setSessionWakeups([]);
      return;
    }
    const ctrl = new AbortController();
    void fetchSessionWakeups(hubUrl, session.id, {
      includeRolloverChain: true,
      signal: ctrl.signal,
    })
      .then((res) => {
        const active = res.jobs
          .filter((j) => j.scheduleMode === "once" && j.enabled && !j.firedAt)
          .sort((a, b) => (a.runAt ?? Number.MAX_SAFE_INTEGER) - (b.runAt ?? Number.MAX_SAFE_INTEGER));
        setSessionWakeups(active);
      })
      .catch(() => undefined);
    return () => ctrl.abort();
  }, [
    hubUrl,
    session.id,
    session.pendingWakeupsCount,
    session.nextWakeupAt,
    session.derivedState,
    cronEventTick,
  ]);

  const activeSessionWakeup = useMemo(
    () =>
      resolveActiveSessionWakeup({
        sessionWakeups,
        pendingWakeupsCount: session.pendingWakeupsCount,
        nextWakeupAt: session.nextWakeupAt,
        derivedState: session.derivedState,
      }),
    [sessionWakeups, session.nextWakeupAt, session.pendingWakeupsCount, session.derivedState],
  );

  async function handleTriggerWakeupNow() {
    const target = sessionWakeups[0];
    if (!target || wakeupActionBusy) {
      onOpenInspector("schedule");
      return;
    }
    setWakeupActionBusy(true);
    try {
      await triggerCronJobNow(hubUrl, target.id);
      toast.success(`已立即唤醒「${target.name}」`);
      setSessionWakeups((prev) => prev.filter((j) => j.id !== target.id));
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "立即唤醒失败");
    } finally {
      setWakeupActionBusy(false);
    }
  }

  async function handleCancelWakeup() {
    const target = sessionWakeups[0];
    if (!target || wakeupActionBusy) {
      onOpenInspector("schedule");
      return;
    }
    setWakeupActionBusy(true);
    try {
      await deleteCronJob(hubUrl, target.id);
      toast.success(`已取消定时唤醒「${target.name}」`);
      setSessionWakeups((prev) => prev.filter((j) => j.id !== target.id));
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "取消唤醒失败");
    } finally {
      setWakeupActionBusy(false);
    }
  }

  async function handleDismissPlan() {
    if (planDismissBusy) return;
    setPlanDismissBusy(true);
    try {
      await clearSessionPlan(hubUrl, activeStreamSessionIdRef.current);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "清除计划失败");
    } finally {
      setPlanDismissBusy(false);
    }
  }

  async function handleRefreshTitleFromGoal() {
    if (refreshingTitle) return;
    setRefreshingTitle(true);
    try {
      const res = await refreshSessionTitleFromGoal(hubUrl, activeStreamSessionIdRef.current);
      if (res.updated && res.title) {
        setTitleDraft(res.title);
        toast.success(`已按当前目标更新标题：${res.title}`);
        onRefresh();
      } else {
        toast.info("当前标题已匹配最新目标，无需更新");
      }
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "按当前目标更新标题失败");
    } finally {
      setRefreshingTitle(false);
    }
  }

  async function handleQuickUpgradeToWorkstream() {
    if (savingWsLink) return;
    setSavingWsLink(true);
    try {
      const prefill = buildWorkstreamPrefillFromSession(session, bot?.name);
      const created = await hubFetch<{ workstream: WorkstreamRecord }>(hubUrl, "/api/v1/workstreams", {
        method: "POST",
        body: JSON.stringify({
          title: prefill.title,
          phase: "in_progress",
          coordinatorBotId: prefill.coordinatorBotId || null,
          ...(prefill.briefMd ? { briefMd: prefill.briefMd } : {}),
        }),
      });
      await bindSessionToWorkstream(hubUrl, created.workstream.id, session.id, true);
      setWorkstreamModalOpen(false);
      toast.success(`已一键升级并关联需求「${created.workstream.title}」`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "一键升级为需求失败");
    } finally {
      setSavingWsLink(false);
    }
  }

  const handleQuickEditLastTurn = useCallback(() => {
    for (let i = turns.length - 1; i >= 0; i--) {
      const t = turns[i]!;
      if (
        !t.userEvent ||
        parseChildReport(t.userEvent.text).isChildReport ||
        isSyntheticSystemTurn(t.userEvent.text)
      ) {
        continue;
      }
      startRollbackEdit({
        turnIndex: t.turnIndex,
        text: parseChannelMessage(t.userEvent.text).body,
        artifacts: t.userEvent.artifacts,
      });
      return;
    }
  }, [turns, startRollbackEdit]);

  const handleExportSession = useCallback(
    async (format: SessionExportFormat) => {
      try {
        const res = await exportSessionToDownload(hubUrl, session.id, format, true);
        toast.success(`已导出 ${res.filename}`);
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "导出会话失败");
      }
    },
    [hubUrl, session.id],
  );

  const botCapability = normalizePermissionCapability(bot?.permissionPolicy);
  const botPermissionCeiling = PERMISSION_RANK[botCapability];
  const botPermissionBadge = formatPermissionBadge(bot?.permissionPolicy);
  const pasteShortcutLabel = formatShortcut("V");

  // Ref-backed stable wrappers for header action callbacks so MemoConversationHeader
  // never re-renders while typing in the composer.
  const latestHeaderActionsRef = useRef({
    handleSaveTitle,
    handleRefreshTitleFromGoal,
    handleQuickUpgradeToWorkstream,
    handleSaveWorkstreamLink,
    handleDetachWorkstream,
    handleConfirmFork,
  });
  latestHeaderActionsRef.current = {
    handleSaveTitle,
    handleRefreshTitleFromGoal,
    handleQuickUpgradeToWorkstream,
    handleSaveWorkstreamLink,
    handleDetachWorkstream,
    handleConfirmFork,
  };

  const stableHeaderActions = useMemo(
    () => ({
      handleSaveTitle: () => latestHeaderActionsRef.current.handleSaveTitle(),
      handleRefreshTitleFromGoal: () => latestHeaderActionsRef.current.handleRefreshTitleFromGoal(),
      handleQuickUpgradeToWorkstream: () =>
        latestHeaderActionsRef.current.handleQuickUpgradeToWorkstream(),
      handleSaveWorkstreamLink: () => latestHeaderActionsRef.current.handleSaveWorkstreamLink(),
      handleDetachWorkstream: () => latestHeaderActionsRef.current.handleDetachWorkstream(),
      handleConfirmFork: () => latestHeaderActionsRef.current.handleConfirmFork(),
    }),
    [],
  );

  // Ref-backed stable wrappers for turn-level callbacks so React.memo(ConversationTurnBlock)
  // never re-renders completed turns on 250ms stopwatch ticks or unrelated stage state updates.
  const latestTurnActionsRef = useRef({
    handleQuickReply,
    handleResolveApproval,
    handleCancelTakeover,
    handleAnswerDecision,
    handleDismissDecision,
    handleInlineRollback,
    handleRollbackAndResend,
    handleInterruptQueuedSteer,
    handleCopyText,
  });
  latestTurnActionsRef.current = {
    handleQuickReply,
    handleResolveApproval,
    handleCancelTakeover,
    handleAnswerDecision,
    handleDismissDecision,
    handleInlineRollback,
    handleRollbackAndResend,
    handleInterruptQueuedSteer,
    handleCopyText,
  };

  const stableTurnActions = useMemo(
    () => ({
      handleQuickReply: (optionText: string) =>
        latestTurnActionsRef.current.handleQuickReply(optionText),
      handleResolveApproval: (
        approvalId: string,
        decision: Parameters<typeof handleResolveApproval>[1],
      ) => latestTurnActionsRef.current.handleResolveApproval(approvalId, decision),
      handleCancelTakeover: (takeoverId: string) =>
        latestTurnActionsRef.current.handleCancelTakeover(takeoverId),
      handleAnswerDecision: (
        decisionId: string,
        payload: Parameters<typeof handleAnswerDecision>[1],
      ) => latestTurnActionsRef.current.handleAnswerDecision(decisionId, payload),
      handleDismissDecision: (decisionId: string) =>
        latestTurnActionsRef.current.handleDismissDecision(decisionId),
      handleInlineRollback: (cp: Parameters<typeof handleInlineRollback>[0]) =>
        latestTurnActionsRef.current.handleInlineRollback(cp),
      handleRollbackAndResend: (
        turnIndex: number,
        nextPrompt: string,
        actionLabel: string,
        artifacts?: Parameters<typeof handleRollbackAndResend>[3],
      ) =>
        latestTurnActionsRef.current.handleRollbackAndResend(
          turnIndex,
          nextPrompt,
          actionLabel,
          artifacts,
        ),
      handleInterruptQueuedSteer: (steer: TurnSteerItem) =>
        latestTurnActionsRef.current.handleInterruptQueuedSteer(steer),
      handleCopyText: (key: string, text: string) =>
        latestTurnActionsRef.current.handleCopyText(key, text),
    }),
    [],
  );

  return {
    cancellingTakeoverId,
    busyDecisionId,
    interruptingSteerId,
    prompt,
    setPromptState,
    attachments,
    clearAllAttachments,
    removeAttachmentById,
    permissionMode,
    isNonOwnerLocked,
    handleChangePermissionMode,
    permissionLevel,
    setPermissionLevel,
    sending,
    editingTitle,
    setEditingTitle,
    titleDraft,
    setTitleDraft,
    refreshingTitle,
    activeSessionWakeup,
    wakeupActionBusy,
    planDismissBusy,
    customModelInput,
    setCustomModelInput,
    refreshProviderCatalog,
    copiedKey,
    rollingBackTurn,
    dragHoverActive,
    setDragHoverActive,
    slashActiveIdx,
    setSlashActiveIdx,
    workstreamModalOpen,
    setWorkstreamModalOpen,
    wsDraftId,
    setWsDraftId,
    wsDraftStageTag,
    setWsDraftStageTag,
    wsDraftContextMode,
    setWsDraftContextMode,
    wsIncludeSubtree,
    setWsIncludeSubtree,
    savingWsLink,
    openWorkstreamModal,
    editingTurn,
    setEditingTurn,
    rollbackEdit,
    startRollbackEdit,
    cancelRollbackEdit,
    resetRollbackEditState,
    rollbackOnlyPlan,
    setRollbackOnlyPlan,
    rollbackBackfillChecked,
    setRollbackBackfillChecked,
    openRollbackOnlyFromCheckpoint,
    openRollbackOnlyFromTurn,
    handleConfirmRollbackOnly,
    sendShortcut,
    handleChangeSendShortcut,
    forkModalOpen,
    setForkModalOpen,
    forkTargetTurn,
    forkTitleDraft,
    setForkTitleDraft,
    forkCloneWorktree,
    setForkCloneWorktree,
    forkBranchDraft,
    setForkBranchDraft,
    forkIncludeUncommitted,
    setForkIncludeUncommitted,
    forking,
    openForkModal,
    handleConfirmFork: stableHeaderActions.handleConfirmFork,
    fileInputRef,
    textareaRef,
    setPromptProgrammatically,
    syncTextareaHeight,
    modelGroups,
    matchedSlashCommands,
    showSlashHints,
    botPermissionCeiling,
    botPermissionBadge,
    pasteShortcutLabel,
    handleUploadFiles,
    handleRetryAttachment,
    handlePaste,
    handleSaveTitle: stableHeaderActions.handleSaveTitle,
    handleRefreshTitleFromGoal: stableHeaderActions.handleRefreshTitleFromGoal,
    handleQuickUpgradeToWorkstream: stableHeaderActions.handleQuickUpgradeToWorkstream,
    handleExportSession,
    handleQuickEditLastTurn,
    handleTriggerWakeupNow,
    handleCancelWakeup,
    handleDismissPlan,
    handleSaveWorkstreamLink: stableHeaderActions.handleSaveWorkstreamLink,
    handleDetachWorkstream: stableHeaderActions.handleDetachWorkstream,
    handleSwitchModel,
    executeSlashCommand,
    handleQuickReply: stableTurnActions.handleQuickReply,
    handleSendImmediateCommand,
    handleSendOrSteer,
    activeNativeCommand,
    setActiveNativeCommand,
    modelMenuOpenNonce,
    handleCancel,
    handleResolveApproval: stableTurnActions.handleResolveApproval,
    handleCancelTakeover: stableTurnActions.handleCancelTakeover,
    handleAnswerDecision: stableTurnActions.handleAnswerDecision,
    handleDismissDecision: stableTurnActions.handleDismissDecision,
    handleInlineRollback: stableTurnActions.handleInlineRollback,
    handleRollbackAndResend: stableTurnActions.handleRollbackAndResend,
    handleInterruptQueuedSteer: stableTurnActions.handleInterruptQueuedSteer,
    handleCopyText: stableTurnActions.handleCopyText,
  };
}
