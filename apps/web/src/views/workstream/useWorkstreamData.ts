import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";
import {
  classifyWorktreeHealth,
  hubFetch,
  type WorkstreamArchivePreview,
  type WorkstreamDetailResponse,
  type WorkstreamDoc,
  type WorkstreamRecord,
  type WorkstreamWorktreeHealth,
} from "../../lib/api.js";
import type { ConfirmFn } from "../../components/ConfirmDialog.js";
import {
  reconcileSelectedRemoveIds,
  removeWorkstreamDocSummary,
  shouldAutoLoadArchivePreview,
  upsertWorkstreamDocSummary,
  type WorkstreamSubTab,
} from "./helpers.js";

export interface WorktreeCleanupSelection {
  selected: Set<string>;
  confirmedForce: Set<string>;
}

const EMPTY_CLEANUP_SELECTION: WorktreeCleanupSelection = {
  selected: new Set(),
  confirmedForce: new Set(),
};

export interface UseWorkstreamDataOptions {
  hubUrl: string;
  workstreamId: string;
  workstreamStatusFallback?: WorkstreamRecord["status"];
  subTab: WorkstreamSubTab;
  confirm: ConfirmFn;
  onRefresh: () => void;
  onWorkstreamReset?: () => void;
}

export function useWorkstreamData({
  hubUrl,
  workstreamId,
  workstreamStatusFallback,
  subTab,
  confirm,
  onRefresh,
  onWorkstreamReset,
}: UseWorkstreamDataOptions) {
  const [detail, setDetail] = useState<WorkstreamDetailResponse | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(true);
  const [detailError, setDetailError] = useState<string | null>(null);
  const [briefForceResetSeq, setBriefForceResetSeq] = useState(0);

  const [archivePreview, setArchivePreview] = useState<WorkstreamArchivePreview | null>(null);
  const [loadingPreview, setLoadingPreview] = useState(false);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [cleanupSelection, setCleanupSelection] = useState<WorktreeCleanupSelection>(EMPTY_CLEANUP_SELECTION);
  const [reopening, setReopening] = useState(false);

  const detailReqSeqRef = useRef(0);
  const previewReqSeqRef = useRef(0);
  const cleanupSelectionRef = useRef<WorktreeCleanupSelection>(cleanupSelection);
  cleanupSelectionRef.current = cleanupSelection;
  const onWorkstreamResetRef = useRef(onWorkstreamReset);
  onWorkstreamResetRef.current = onWorkstreamReset;

  const isArchived = (detail?.workstream.status ?? workstreamStatusFallback) === "archived";
  const worktreeCount = detail?.worktrees.length ?? 0;

  const loadDetail = useCallback(
    async (opts?: { preserveBriefDraft?: boolean }) => {
      const preserveBriefDraft = opts?.preserveBriefDraft ?? true;
      const seq = ++detailReqSeqRef.current;
      setLoadingDetail(true);
      setDetailError(null);
      try {
        const res = await hubFetch<WorkstreamDetailResponse>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(workstreamId)}`,
        );
        if (seq !== detailReqSeqRef.current) return;
        setDetail(res);
        if (!preserveBriefDraft) {
          setBriefForceResetSeq((n) => n + 1);
        }
      } catch (err) {
        if (seq !== detailReqSeqRef.current) return;
        setDetailError(err instanceof Error ? err.message : "加载事项详情失败");
      } finally {
        if (seq === detailReqSeqRef.current) {
          setLoadingDetail(false);
        }
      }
    },
    [hubUrl, workstreamId],
  );

  const loadArchivePreview = useCallback(async () => {
    const seq = ++previewReqSeqRef.current;
    setLoadingPreview(true);
    setPreviewError(null);
    try {
      const res = await hubFetch<WorkstreamArchivePreview>(
        hubUrl,
        `/api/v1/workstreams/${encodeURIComponent(workstreamId)}/archive-preview`,
      );
      if (seq !== previewReqSeqRef.current) return;
      setArchivePreview(res);

      // Reconcile selected worktree cleanup IDs against newly probed Git health
      const prevSel = cleanupSelectionRef.current;
      if (prevSel.selected.size > 0 || prevSel.confirmedForce.size > 0) {
        const reconciled = reconcileSelectedRemoveIds(prevSel.selected, prevSel.confirmedForce, res.worktrees);
        const nextSelection: WorktreeCleanupSelection = {
          selected: reconciled.selectedRemoveIds,
          confirmedForce: reconciled.confirmedForceIds,
        };
        cleanupSelectionRef.current = nextSelection;
        setCleanupSelection(nextSelection);
        if (reconciled.deselectedIds.length > 0) {
          toast.info(`检测到 Git 状态变化，已自动取消 ${reconciled.deselectedIds.length} 个不再安全可回收的 Worktree 勾选`);
        }
      }
    } catch (err) {
      if (seq !== previewReqSeqRef.current) return;
      setPreviewError(err instanceof Error ? err.message : "获取归档状态预览失败");
    } finally {
      if (seq === previewReqSeqRef.current) {
        setLoadingPreview(false);
      }
    }
  }, [hubUrl, workstreamId]);

  // Reset cleanly on workstream switch
  useEffect(() => {
    previewReqSeqRef.current += 1;
    setDetail(null);
    setDetailError(null);
    setArchivePreview(null);
    setLoadingPreview(false);
    setPreviewError(null);
    const resetSel: WorktreeCleanupSelection = { selected: new Set(), confirmedForce: new Set() };
    cleanupSelectionRef.current = resetSel;
    setCleanupSelection(resetSel);
    onWorkstreamResetRef.current?.();
    void loadDetail({ preserveBriefDraft: false });
  }, [workstreamId, loadDetail]);

  // Auto-load archive preview once when entering worktrees/archive tab (NEVER loop on previewError!)
  useEffect(() => {
    if (
      shouldAutoLoadArchivePreview({
        subTab,
        isArchived,
        hasArchivePreview: Boolean(archivePreview),
        loadingPreview,
        previewError,
        worktreeCount,
      })
    ) {
      void loadArchivePreview();
    }
  }, [subTab, isArchived, archivePreview, loadingPreview, previewError, worktreeCount, loadArchivePreview]);

  const handleWorkstreamSaved = useCallback(
    (updated: WorkstreamRecord) => {
      setDetail((prev) => (prev ? { ...prev, workstream: updated } : prev));
      onRefresh();
    },
    [onRefresh],
  );

  // Update detail.docs locally on save/delete so the left Brief form is NEVER clobbered
  const handleDocSaved = useCallback(
    (savedDoc: WorkstreamDoc) => {
      setDetail((prev) =>
        prev ? { ...prev, docs: upsertWorkstreamDocSummary(prev.docs, savedDoc) } : prev,
      );
      onRefresh();
    },
    [onRefresh],
  );

  const handleDocDeleted = useCallback(
    (slug: string) => {
      setDetail((prev) =>
        prev ? { ...prev, docs: removeWorkstreamDocSummary(prev.docs, slug) } : prev,
      );
      onRefresh();
    },
    [onRefresh],
  );

  const handleToggleRemoveWorktree = useCallback(
    async (item: WorkstreamWorktreeHealth) => {
      const id = item.worktree.id;
      const health = classifyWorktreeHealth(item);
      if (!health.canRemove) return;

      if (cleanupSelectionRef.current.selected.has(id)) {
        const nextSelected = new Set(cleanupSelectionRef.current.selected);
        nextSelected.delete(id);
        const nextForce = new Set(cleanupSelectionRef.current.confirmedForce);
        nextForce.delete(id);
        const next = { selected: nextSelected, confirmedForce: nextForce };
        cleanupSelectionRef.current = next;
        setCleanupSelection(next);
        return;
      }

      let addForce = false;
      if (health.requiresForce) {
        const ok = await confirm({
          title: `强制清理有风险的 Worktree (${item.worktree.branch})？`,
          description: `${health.detail}\n\n勾选后将在归档时对此 Worktree 执行强制移除（git worktree remove --force），未提交改动将无法恢复！`,
          detail: item.worktree.worktreePath,
          confirmLabel: "我已知晓风险，允许强制清理",
          variant: "danger",
        });
        if (!ok) return;
        addForce = true;
      }

      const nextSelected = new Set(cleanupSelectionRef.current.selected);
      nextSelected.add(id);
      const nextForce = new Set(cleanupSelectionRef.current.confirmedForce);
      if (addForce) nextForce.add(id);
      const next = { selected: nextSelected, confirmedForce: nextForce };
      cleanupSelectionRef.current = next;
      setCleanupSelection(next);
    },
    [confirm],
  );

  const handleSelectAllSafeWorktrees = useCallback(() => {
    if (!archivePreview) return;
    const nextSelected = new Set(cleanupSelectionRef.current.selected);
    for (const item of archivePreview.worktrees) {
      const health = classifyWorktreeHealth(item);
      if (health.canRemove && !health.requiresForce && item.safeToRemove) {
        nextSelected.add(item.worktree.id);
      }
    }
    const next = { selected: nextSelected, confirmedForce: new Set(cleanupSelectionRef.current.confirmedForce) };
    cleanupSelectionRef.current = next;
    setCleanupSelection(next);
  }, [archivePreview]);

  const handleArchived = useCallback(async () => {
    const empty: WorktreeCleanupSelection = { selected: new Set(), confirmedForce: new Set() };
    cleanupSelectionRef.current = empty;
    setCleanupSelection(empty);
    setArchivePreview(null);
    setPreviewError(null);
    await loadDetail({ preserveBriefDraft: false });
    onRefresh();
  }, [loadDetail, onRefresh]);

  const handleReopenWorkstream = useCallback(
    async (ws: WorkstreamRecord | null, restoreSessions: boolean) => {
      if (!ws || ws.status !== "archived") return;
      const ok = await confirm({
        title: `重新激活事项「${ws.title}」？`,
        description: restoreSessions
          ? "事项将恢复为活跃状态，并同步恢复关联的历史会话以便继续推进。"
          : "事项将恢复为活跃状态（历史已归档会话保持归档，你可以新建阶段会话）。",
        confirmLabel: "重新激活",
      });
      if (!ok) return;

      setReopening(true);
      try {
        const res = await hubFetch<{ workstream: WorkstreamRecord; restoredSessionIds: string[] }>(
          hubUrl,
          `/api/v1/workstreams/${encodeURIComponent(ws.id)}/reopen`,
          {
            method: "POST",
            body: JSON.stringify({ restoreSessions }),
          },
        );
        toast.success(
          `已重新激活事项「${res.workstream.title}」${res.restoredSessionIds.length > 0 ? `（恢复 ${res.restoredSessionIds.length} 条会话）` : ""}`,
        );
        setArchivePreview(null);
        setPreviewError(null);
        await loadDetail({ preserveBriefDraft: false });
        onRefresh();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "重新激活事项失败");
      } finally {
        setReopening(false);
      }
    },
    [confirm, hubUrl, loadDetail, onRefresh],
  );

  return {
    detail,
    loadingDetail,
    detailError,
    briefForceResetSeq,
    archivePreview,
    loadingPreview,
    previewError,
    cleanupSelection,
    reopening,
    loadDetail,
    loadArchivePreview,
    handleWorkstreamSaved,
    handleDocSaved,
    handleDocDeleted,
    handleToggleRemoveWorktree,
    handleSelectAllSafeWorktrees,
    handleArchived,
    handleReopenWorkstream,
  };
}
