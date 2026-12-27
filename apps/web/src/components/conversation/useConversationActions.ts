import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, Dispatch, MutableRefObject, SetStateAction } from "react";
import { toast } from "sonner";
import {
  answerDecision,
  bindSessionToWorkstream,
  buildWorkstreamPrefillFromSession,
  cancelBrowserTakeover,
  deleteCronJob,
  dismissDecision,
  fetchSessionWakeups,
  forkSession,
  formatPermissionBadge,
  hubFetch,
  isCrossOriginHub,
  normalizePermissionCapability,
  refreshSessionTitleFromGoal,
  triggerCronJobNow,
  uploadArtifact,
  type ApprovalDecision,
  type BotSummary,
  type CronJobRecord,
  type NodeSummary,
  type PermissionCapability,
  type ProviderCatalogEntry,
  type RolloverChainResponse,
  type SessionContextMode,
  type SessionSummary,
  type UploadedArtifactRef,
  type WorkstreamRecord,
} from "../../lib/api.js";
import {
  parseChannelMessage,
  type CheckpointSummary,
  type ConversationTurn,
} from "../../lib/chat-stream.js";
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
  base64ToBlob,
  IMAGE_EXT_RE,
  PERMISSION_RANK,
  revokeAttachmentPreviewUrl,
  SLASH_COMMANDS,
  type InspectorOpenContext,
  type PendingAttachment,
} from "./helpers.js";

export interface UseConversationActionsParams {
  hubUrl: string;
  session: SessionSummary;
  bot: BotSummary | null;
  node: NodeSummary | null;
  bots: BotSummary[];
  effectiveCwd: string;
  isRunning: boolean;
  turns: ConversationTurn[];
  activeStreamSessionId: string;
  activeStreamSessionIdRef: MutableRefObject<string>;
  rolloverChainRef: MutableRefObject<RolloverChainResponse | null>;
  loadedEarlierRef: MutableRefObject<boolean>;
  userAtBottomRef: MutableRefObject<boolean>;
  lastProcessedLiveRolloverKeyRef: MutableRefObject<string>;
  setOptimisticMsg: Dispatch<SetStateAction<{ text: string; createdAt: number } | null>>;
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
}

export function useConversationActions({
  hubUrl,
  session,
  bot,
  node,
  bots,
  effectiveCwd,
  isRunning,
  turns,
  activeStreamSessionId,
  activeStreamSessionIdRef,
  rolloverChainRef,
  loadedEarlierRef,
  userAtBottomRef,
  lastProcessedLiveRolloverKeyRef,
  setOptimisticMsg,
  performSeamlessRolloverHandoff,
  onConsumeLiveRollover,
  onOpenSession,
  onRefresh,
  onOpenInspector,
  onCreateNewSessionForBot,
}: UseConversationActionsParams) {
  const confirm = useConfirm();
  const [cancellingTakeoverId, setCancellingTakeoverId] = useState<string | null>(null);
  const [busyDecisionId, setBusyDecisionId] = useState<string | null>(null);

  const initialDraft = getSessionComposerDraft(activeStreamSessionId, hubUrl);
  const [prompt, setPromptState] = useState(() => initialDraft?.text ?? "");
  const [attachments, setAttachments] = useState<PendingAttachment[]>(
    () => initialDraft?.attachments ?? [],
  );
  const promptRef = useRef(prompt);
  promptRef.current = prompt;
  const attachmentsRef = useRef(attachments);
  attachmentsRef.current = attachments;
  const activeBlobUrlsRef = useRef<Set<string>>(new Set());
  const inFlightUploadsRef = useRef<Map<string, Promise<PendingAttachment | null>>>(new Map());
  const lastDraftHydratedSessionRef = useRef<string>(activeStreamSessionId);
  const skipNextDraftSyncRef = useRef<boolean>(false);

  const clearAllAttachments = useCallback((opts?: { revokeUrls?: boolean }) => {
    const shouldRevoke = opts?.revokeUrls !== false;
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

  const [permissionLevel, setPermissionLevel] = useState<PermissionCapability>(() =>
    normalizePermissionCapability(bot?.permissionPolicy),
  );
  const [sending, setSending] = useState(false);
  const [editingTitle, setEditingTitle] = useState(false);
  const [titleDraft, setTitleDraft] = useState(session.title ?? "");
  const [refreshingTitle, setRefreshingTitle] = useState(false);
  const [sessionWakeups, setSessionWakeups] = useState<CronJobRecord[]>([]);
  const [wakeupActionBusy, setWakeupActionBusy] = useState(false);
  const [customModelInput, setCustomModelInput] = useState(session.model);
  const [providerCatalog, setProviderCatalog] = useState<ProviderCatalogEntry[]>([]);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [rollingBackTurn, setRollingBackTurn] = useState<number | null>(null);
  const [dragHoverActive, setDragHoverActive] = useState(false);
  const [slashActiveIdx, setSlashActiveIdx] = useState(0);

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

  // Programmatic textarea value setter that avoids overwriting during normal typing (preserves macOS WKWebView Cmd+Z undo stack — P1-02)
  const setPromptProgrammatically = useCallback((nextVal: string) => {
    setPromptState(nextVal);
    const el = textareaRef.current;
    if (el && el.value !== nextVal) {
      el.value = nextVal;
      el.style.height = "auto";
      el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
    }
  }, []);

  // Hydrate initial uncontrolled textarea value on mount when restoring a persisted draft
  useEffect(() => {
    const el = textareaRef.current;
    if (el && promptRef.current && el.value !== promptRef.current) {
      el.value = promptRef.current;
      el.style.height = "auto";
      el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
    }
  }, []);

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
    const saved = getSessionComposerDraft(activeStreamSessionId, hubUrl);
    setPromptProgrammatically(saved?.text ?? "");
    setAttachments(saved?.attachments ?? []);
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
    el.style.height = "auto";
    el.style.height = `${Math.min(200, Math.max(44, el.scrollHeight))}px`;
  }, []);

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
      const res = enterRollbackEditMode<PendingAttachment>({
        currentDraft: { text: prompt, attachments },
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
        revokeUnusedAttachmentUrls(attachments, stashedIds);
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
      prompt,
      attachments,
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

  // Load provider model catalog for real model preset selector (P1-08)
  useEffect(() => {
    let cancelled = false;
    void hubFetch<{ providers: ProviderCatalogEntry[] }>(hubUrl, "/api/v1/providers/models")
      .then((res) => {
        if (!cancelled) setProviderCatalog(res.providers ?? []);
      })
      .catch(() => undefined);
    return () => {
      cancelled = true;
    };
  }, [hubUrl]);

  useEffect(() => {
    setTitleDraft(session.title ?? "");
    setCustomModelInput(session.model);
    setWsDraftId(session.workstreamId ?? "");
    setWsDraftStageTag(session.stageTag ?? "");
    setWsDraftContextMode(session.contextMode ?? "standard");
    const botCap = normalizePermissionCapability(bot?.permissionPolicy);
    setPermissionLevel((prev) => {
      const ceiling = PERMISSION_RANK[botCap];
      const curr = PERMISSION_RANK[prev];
      return curr > ceiling ? botCap : prev;
    });
  }, [
    session.id,
    session.title,
    session.model,
    session.workstreamId,
    session.stageTag,
    session.contextMode,
    bot?.permissionPolicy,
  ]);

  // Native Tauri drag-hover overlay + smart cross-node/image upload (P0-05)
  useEffect(() => {
    const unsubHover = subscribeNativeDragHover((active) => {
      setDragHoverActive(active);
    });
    const unsubDrop = subscribeNativeFileDrop((paths) => {
      setDragHoverActive(false);
      void (async () => {
        const desktopPlatform = desktopPlatformRef.current;
        const targetIsRemote =
          isCrossOriginHub(hubUrl) ||
          (Boolean(desktopPlatform) && Boolean(node?.platform) && desktopPlatform !== node?.platform);

        let uploadedCount = 0;
        let localPathCount = 0;

        for (const p of paths) {
          const filename = p.split(/[\\/]/).pop() || p;
          const isImage = IMAGE_EXT_RE.test(filename);
          if (isImage || targetIsRemote) {
            const payload = await readDroppedFileBase64(p);
            if (payload) {
              try {
                const blob = base64ToBlob(payload.base64, payload.mimeType);
                const uploaded = await uploadArtifact(hubUrl, blob, {
                  filename: payload.filename || filename,
                  sessionId: activeStreamSessionIdRef.current,
                });
                const previewUrl = payload.mimeType.startsWith("image/")
                  ? `data:${payload.mimeType};base64,${payload.base64}`
                  : undefined;
                setAttachments((prev) => [
                  ...prev,
                  {
                    id: uploaded.artifactId,
                    kind: "artifact",
                    label: payload.filename || filename,
                    previewUrl,
                    artifact: uploaded,
                  },
                ]);
                uploadedCount += 1;
                continue;
              } catch (err) {
                toast.error(err instanceof Error ? err.message : `上传 ${filename} 失败`);
                continue;
              }
            } else if (targetIsRemote) {
              toast.warning(`无法自动上传 ${filename}（可能超过 20MB 限制或为目录）`);
              continue;
            }
          }

          setAttachments((prev) => [
            ...prev,
            {
              id: `path_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
              kind: "local_path",
              label: filename,
              localPath: p,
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
  }, [hubUrl, activeStreamSessionId, node?.platform, activeStreamSessionIdRef]);

  const modelGroups = useMemo(() => {
    const primary: Array<{ id: string; label: string; contextWindowTokens?: number }> = [];
    const others: Array<{ id: string; label: string; contextWindowTokens?: number }> = [];
    const seen = new Set<string>();

    const matchingProvider = providerCatalog.find(
      (p) => p.id === session.provider || p.id === bot?.defaultProvider,
    );
    if (matchingProvider) {
      for (const m of matchingProvider.models) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          primary.push(m);
        }
      }
    }
    if (session.model && !seen.has(session.model)) {
      seen.add(session.model);
      primary.unshift({ id: session.model, label: session.model });
    }
    if (bot?.defaultModel && !seen.has(bot.defaultModel)) {
      seen.add(bot.defaultModel);
      primary.push({ id: bot.defaultModel, label: bot.defaultModel });
    }

    for (const p of providerCatalog) {
      if (p.id === matchingProvider?.id) continue;
      for (const m of p.models) {
        if (!seen.has(m.id)) {
          seen.add(m.id);
          others.push({ id: m.id, label: `${m.label} (${p.label})`, contextWindowTokens: m.contextWindowTokens });
        }
      }
    }
    for (const b of bots) {
      if (b.defaultModel && !seen.has(b.defaultModel)) {
        seen.add(b.defaultModel);
        others.push({ id: b.defaultModel, label: b.defaultModel });
      }
    }

    return { primary, others };
  }, [providerCatalog, session.provider, session.model, bot?.defaultProvider, bot?.defaultModel, bots]);

  const startSingleFileUpload = useCallback(
    (
      tempId: string,
      file: File,
      targetSessionId: string,
      baseAttachment: PendingAttachment,
    ): Promise<PendingAttachment | null> => {
      const uploadPromise = uploadArtifact(hubUrl, file, {
        filename: file.name,
        sessionId: targetSessionId,
      })
        .then((uploaded): PendingAttachment => {
          const readyAttachment: PendingAttachment = {
            ...baseAttachment,
            id: tempId,
            kind: "artifact",
            label: file.name || `图片 (${uploaded.mime})`,
            mimeType: file.type || uploaded.mime,
            byteSize: file.size || uploaded.byteSize,
            artifact: uploaded,
            status: "ready",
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
        .catch((err): PendingAttachment => {
          const message = err instanceof Error ? err.message : "附件上传失败";
          const failedAttachment: PendingAttachment = {
            ...baseAttachment,
            id: tempId,
            status: "error",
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
        const isImg = file.type.startsWith("image/") || IMAGE_EXT_RE.test(file.name);
        const previewUrl =
          isImg && typeof URL !== "undefined" && typeof URL.createObjectURL === "function"
            ? URL.createObjectURL(file)
            : undefined;
        if (previewUrl) {
          activeBlobUrlsRef.current.add(previewUrl);
        }
        const attachment: PendingAttachment = {
          id: tempId,
          kind: "artifact",
          label: file.name || (isImg ? "粘贴的图片" : "附件"),
          mimeType: file.type || undefined,
          byteSize: file.size,
          previewUrl,
          status: "uploading",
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

  async function handleSwitchModel(nextModel: string, nextEffort?: string) {
    const m = nextModel.trim();
    if (!m) return;
    try {
      await hubFetch(hubUrl, `/api/v1/sessions/${encodeURIComponent(activeStreamSessionIdRef.current)}/switch-model`, {
        method: "POST",
        body: JSON.stringify({ model: m, effort: nextEffort ?? session.effort }),
      });
      toast.success(`已切换模型为 ${m} (${nextEffort ?? session.effort})`);
      onRefresh();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "模型切换失败");
    }
  }

  const executeSlashCommand = useCallback(
    (cmd: string): boolean => {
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
    [bot, onCreateNewSessionForBot, onOpenInspector, setPromptProgrammatically],
  );

  async function sendTurnPrompt(textToSend: string, artifactRefs: UploadedArtifactRef[] = []) {
    const targetSessionId = activeStreamSessionIdRef.current;
    setOptimisticMsg({ text: textToSend, createdAt: Date.now() });
    userAtBottomRef.current = true;
    const res = await hubFetch<{
      sessionId?: string;
      rolledOverFrom?: string;
      rolloverReason?: string | null;
      continuityBrief?: string | null;
      turnIndex?: number;
      runId?: string;
    }>(hubUrl, `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/turns`, {
      method: "POST",
      headers: {
        "x-caller-id": "nous-cockpit",
        "idempotency-key": `cockpit_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`,
      },
      body: JSON.stringify({
        userPrompt: textToSend,
        ...(effectiveCwd ? { cwd: effectiveCwd } : {}),
        permissionLevel,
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

  async function handleSendOrSteer() {
    const rawText = prompt.trim();
    const targetSessionId = activeStreamSessionIdRef.current;
    let currentAttachments = attachmentsRef.current;

    if (!rawText && currentAttachments.length === 0) return;
    if (executeSlashCommand(rawText)) return;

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

    if (!rawText && localPaths.length === 0 && artifactRefs.length === 0) return;

    const composedText =
      localPaths.length > 0
        ? [rawText, ...localPaths.map((p) => `[本地文件] ${p}`)].filter(Boolean).join("\n")
        : rawText || "请查看附加的文件/截图。";

    if (rollbackEditRef.current) {
      await handleRollbackAndResend(
        rollbackEditRef.current.turnIndex,
        composedText,
        "编辑重发",
        artifactRefs,
      );
      return;
    }

    setSending(true);
    try {
      if (isRunning) {
        const res = await hubFetch<{ ok: boolean; mode?: string }>(
          hubUrl,
          `/api/v1/sessions/${encodeURIComponent(targetSessionId)}/steer`,
          {
            method: "POST",
            body: JSON.stringify({
              text: composedText,
              ...(artifactRefs.length > 0 ? { artifacts: artifactRefs } : {}),
            }),
          },
        );
        if (res.ok) {
          setPromptProgrammatically("");
          clearAllAttachments({ revokeUrls: true });
          clearSessionComposerDraft(targetSessionId, { revokeUrls: true });
          toast.success(
            artifactRefs.length > 0
              ? `已发送运行中实时纠偏指令（附带 ${artifactRefs.length} 个附件）`
              : "已发送运行中实时纠偏指令 (Live Steer)",
          );
          onRefresh();
          return;
        }
      }

      setPromptProgrammatically("");
      clearAllAttachments({ revokeUrls: true });
      clearSessionComposerDraft(targetSessionId, { revokeUrls: true });
      await sendTurnPrompt(composedText, artifactRefs);
    } catch (err) {
      setOptimisticMsg(null);
      setPromptProgrammatically(rawText);
      toast.error(err instanceof Error ? err.message : "发送失败");
    } finally {
      setSending(false);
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
          ? "已拒绝该 L2 操作"
          : decision === "allow_tree"
            ? "已批准（本任务树生效）"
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
    payload: { selectedOptionIds?: string[]; customText?: string },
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

  useEffect(() => {
    const shouldFetchWakeups =
      (session.pendingWakeupsCount ?? 0) > 0 || session.derivedState === "waiting_wakeup";
    if (!shouldFetchWakeups) {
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
  }, [hubUrl, session.id, session.pendingWakeupsCount, session.nextWakeupAt, session.derivedState]);

  const activeSessionWakeup = useMemo(() => {
    const nextJob = sessionWakeups[0];
    if (nextJob && typeof nextJob.runAt === "number" && nextJob.runAt > 0) {
      return {
        id: nextJob.id,
        name: nextJob.name,
        runAt: nextJob.runAt,
        count: Math.max(sessionWakeups.length, session.pendingWakeupsCount ?? 1),
      };
    }
    if (typeof session.nextWakeupAt === "number" && session.nextWakeupAt > 0) {
      return {
        runAt: session.nextWakeupAt,
        count: session.pendingWakeupsCount ?? 1,
      };
    }
    return null;
  }, [sessionWakeups, session.nextWakeupAt, session.pendingWakeupsCount]);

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

  const botCapability = normalizePermissionCapability(bot?.permissionPolicy);
  const botPermissionCeiling = PERMISSION_RANK[botCapability];
  const botPermissionBadge = formatPermissionBadge(bot?.permissionPolicy);
  const pasteShortcutLabel = formatShortcut("V");

  return {
    cancellingTakeoverId,
    busyDecisionId,
    prompt,
    setPromptState,
    attachments,
    clearAllAttachments,
    removeAttachmentById,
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
    customModelInput,
    setCustomModelInput,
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
    handleConfirmFork,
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
    handleSaveTitle,
    handleRefreshTitleFromGoal,
    handleQuickUpgradeToWorkstream,
    handleTriggerWakeupNow,
    handleCancelWakeup,
    handleSaveWorkstreamLink,
    handleDetachWorkstream,
    handleSwitchModel,
    executeSlashCommand,
    handleQuickReply,
    handleSendOrSteer,
    handleCancel,
    handleResolveApproval,
    handleCancelTakeover,
    handleAnswerDecision,
    handleDismissDecision,
    handleInlineRollback,
    handleRollbackAndResend,
    handleCopyText,
  };
}
