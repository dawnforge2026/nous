import { useCallback, useState } from "react";
import { toast } from "sonner";
import {
  cancelBrowserTakeover,
  dismissDecision,
  dismissFailedJob,
  dismissFailedJobs,
  dismissOfflineNode,
  dismissTerminalAttention,
  formatNodeDisplay,
  hubFetch,
  replyTerminalAttention,
  retryFailedJob,
  type ApprovalDecision,
  type FailedJobRecord,
  type NodeSummary,
  type PendingApprovalRecord,
  type TerminalAttentionRecord,
} from "../../lib/api.js";
import {
  buildQuickCapturePrefillFromApproval,
  type QuickKnowledgeCapturePrefill,
} from "../QuickKnowledgeCaptureModal.js";
import {
  dispatchDrawerApprovalResolve,
  dispatchDrawerDecisionAnswer,
  dispatchDrawerDraftReview,
  partitionSoftAndHardL2Approvals,
} from "./helpers.js";

export interface UseNeedsYouActionsOptions {
  hubUrl: string;
  sourceLabel: "owner-cockpit" | "owner-drawer";
  onRefresh?: () => void;
  onResolveApproval?: (
    approvalId: string,
    sessionId: string,
    decision: ApprovalDecision,
  ) => void | Promise<void>;
  onAnswerDecision?: (
    decisionId: string,
    payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
  ) => void | Promise<void>;
  onDismissDecision?: (decisionId: string) => void | Promise<void>;
  onCancelTakeover?: (takeoverId: string) => void | Promise<void>;
  onReviewDraft?: (
    draftId: string,
    approve: boolean,
    scope?: "bot" | "global",
  ) => void | Promise<void>;
  onReplyTerminalAttention?: (
    item: TerminalAttentionRecord,
    text: string,
  ) => void | Promise<void>;
  onDismissTerminalAttention?: (item: TerminalAttentionRecord) => void | Promise<void>;
}

/**
 * Shared mutation/triage action hook powering BOTH `NeedsYouView` and `NeedsYouDrawer`.
 * Enforces strict Hard L2 exclusion inside `handleBatchApproveSoftL2`.
 */
export function useNeedsYouActions({
  hubUrl,
  sourceLabel,
  onRefresh,
  onResolveApproval,
  onAnswerDecision,
  onDismissDecision,
  onCancelTakeover,
  onReviewDraft,
  onReplyTerminalAttention,
  onDismissTerminalAttention,
}: UseNeedsYouActionsOptions) {
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchApprovingSoftL2, setBatchApprovingSoftL2] = useState(false);
  const [retryingJobId, setRetryingJobId] = useState<string | null>(null);
  const [dismissingAllFailed, setDismissingAllFailed] = useState(false);
  const [replyDraftById, setReplyDraftById] = useState<Record<string, string>>({});
  const [capturePrefill, setCapturePrefill] = useState<QuickKnowledgeCapturePrefill | null>(null);

  const handleResolveApproval = useCallback(
    async (
      approvalId: string,
      sessionId: string,
      decision: ApprovalDecision,
      approvalRecord?: PendingApprovalRecord,
    ) => {
      setBusyId(`approval:${approvalId}`);
      try {
        await dispatchDrawerApprovalResolve({
          hubUrl,
          approvalId,
          sessionId,
          decision,
          resolvedBy: sourceLabel,
          onResolveApproval,
          onRefresh,
        });
        if (decision === "reject" && approvalRecord) {
          const prefill = buildQuickCapturePrefillFromApproval(approvalRecord, { rejected: true });
          toast.info("可将此次拒绝沉淀为永久记忆或硬红线", {
            action: {
              label: "沉淀规则 / 记忆",
              onClick: () => setCapturePrefill(prefill),
            },
          });
        }
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, sourceLabel, onResolveApproval, onRefresh],
  );

  /**
   * 1-click Soft L2 Batch Approve.
   * HARD SECURITY INVARIANT: strictly partitions out ALL Hard L2 / destructive items so they
   * are NEVER touched by batch approval and always require individual explicit confirmation.
   */
  const handleBatchApproveSoftL2 = useCallback(
    async (approvals: readonly PendingApprovalRecord[]) => {
      const { softApprovals, hardApprovals } = partitionSoftAndHardL2Approvals(approvals);
      if (softApprovals.length === 0) {
        toast.info("当前没有可批量放行的常规审批（高危审批需逐项确认）");
        return { approvedCount: 0, skippedHardCount: hardApprovals.length };
      }
      setBatchApprovingSoftL2(true);
      let approvedCount = 0;
      let failedCount = 0;
      try {
        for (const item of softApprovals) {
          try {
            if (onResolveApproval) {
              await onResolveApproval(item.approvalId, item.sessionId, "allow_once");
            } else {
              await hubFetch(
                hubUrl,
                `/api/v1/approvals/${encodeURIComponent(item.approvalId)}/resolve`,
                {
                  method: "POST",
                  body: JSON.stringify({
                    sessionId: item.sessionId,
                    decision: "allow_once",
                    resolvedBy: sourceLabel,
                  }),
                },
              );
            }
            approvedCount += 1;
          } catch {
            failedCount += 1;
          }
        }
        const hardSuffix =
          hardApprovals.length > 0 ? `；已保留 ${hardApprovals.length} 项高危审批待逐项确认` : "";
        if (failedCount > 0) {
          toast.warning(`已批量放行 ${approvedCount} 项常规审批，${failedCount} 项失败${hardSuffix}`);
        } else {
          toast.success(`已一键放行 ${approvedCount} 项常规审批${hardSuffix}`);
        }
        onRefresh?.();
        return { approvedCount, skippedHardCount: hardApprovals.length };
      } finally {
        setBatchApprovingSoftL2(false);
      }
    },
    [hubUrl, sourceLabel, onResolveApproval, onRefresh],
  );

  const handleAnswerDecision = useCallback(
    async (
      decisionId: string,
      payload: { selectedOptionIds?: string[]; customText?: string; skipGrantBundle?: boolean },
    ) => {
      setBusyId(`decision:${decisionId}`);
      try {
        await dispatchDrawerDecisionAnswer({
          hubUrl,
          decisionId,
          payload,
          answeredBy: sourceLabel === "owner-cockpit" ? "owner-inbox" : "owner-drawer",
          onAnswerDecision,
          onRefresh,
        });
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, sourceLabel, onAnswerDecision, onRefresh],
  );

  const handleDismissDecision = useCallback(
    async (decisionId: string) => {
      setBusyId(`decision:${decisionId}`);
      try {
        if (onDismissDecision) {
          await onDismissDecision(decisionId);
          return;
        }
        await dismissDecision(hubUrl, decisionId, {
          dismissedBy: sourceLabel === "owner-cockpit" ? "owner-inbox" : "owner-drawer",
        });
        toast.info("已忽略此决策请求");
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "忽略决策失败");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, sourceLabel, onDismissDecision, onRefresh],
  );

  const handleCancelTakeover = useCallback(
    async (takeoverId: string) => {
      setBusyId(`takeover:${takeoverId}`);
      try {
        if (onCancelTakeover) {
          await onCancelTakeover(takeoverId);
          return;
        }
        await cancelBrowserTakeover(hubUrl, takeoverId, {
          reason: sourceLabel === "owner-cockpit" ? "needs_you_cancelled" : "drawer_cancelled",
        });
        toast.info("已取消浏览器人工接管请求");
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "取消接管失败");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, sourceLabel, onCancelTakeover, onRefresh],
  );

  const handleReviewDraft = useCallback(
    async (draftId: string, approve: boolean, scope?: "bot" | "global") => {
      setBusyId(`draft:${draftId}`);
      try {
        await dispatchDrawerDraftReview({
          hubUrl,
          draftId,
          approve,
          scope,
          onReviewDraft,
          onRefresh,
        });
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, onReviewDraft, onRefresh],
  );

  const handleReplyTerminal = useCallback(
    async (item: TerminalAttentionRecord) => {
      const text = (replyDraftById[item.id] ?? "").trim();
      if (!text) {
        toast.warning("请输入要发送到终端的回复内容");
        return;
      }
      setBusyId(`terminal:${item.id}`);
      try {
        if (onReplyTerminalAttention) {
          await onReplyTerminalAttention(item, text);
        } else {
          await replyTerminalAttention(hubUrl, item.id, { text, appendNewline: true });
          toast.success(`已向终端「${item.terminalName || item.terminalAddress}」发送回复`);
          onRefresh?.();
        }
        setReplyDraftById((prev) => {
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "发送终端回复失败");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, replyDraftById, onReplyTerminalAttention, onRefresh],
  );

  const handleDismissTerminal = useCallback(
    async (item: TerminalAttentionRecord) => {
      setBusyId(`terminal:${item.id}`);
      try {
        if (onDismissTerminalAttention) {
          await onDismissTerminalAttention(item);
          return;
        }
        await dismissTerminalAttention(hubUrl, item.id);
        toast.info(`已忽略终端「${item.terminalName || item.terminalAddress}」的提醒`);
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "忽略终端提醒失败");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, onDismissTerminalAttention, onRefresh],
  );

  const handleDismissOfflineNode = useCallback(
    async (node: NodeSummary) => {
      setBusyId(`offline:${node.id}`);
      try {
        await dismissOfflineNode(hubUrl, node.id);
        toast.info(`已忽略节点「${formatNodeDisplay(node)}」的离线提醒（直至下次上线后再次离线）`);
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "忽略离线提醒失败");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, onRefresh],
  );

  const handleRetryJob = useCallback(
    async (job: FailedJobRecord) => {
      setRetryingJobId(job.jobId);
      try {
        await retryFailedJob(hubUrl, job.jobId);
        toast.success("已发起重试，执行成功后将自动清除此异常提醒");
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "一键重试任务失败");
      } finally {
        setRetryingJobId(null);
      }
    },
    [hubUrl, onRefresh],
  );

  const handleDismissJob = useCallback(
    async (jobId: string) => {
      setBusyId(`job:${jobId}`);
      try {
        await dismissFailedJob(hubUrl, jobId);
        toast.success("已忽略失败记录");
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "忽略失败记录出错");
      } finally {
        setBusyId(null);
      }
    },
    [hubUrl, onRefresh],
  );

  const handleDismissAllFailedJobs = useCallback(
    async (jobIds: string[]) => {
      if (jobIds.length === 0) return;
      setDismissingAllFailed(true);
      try {
        const res = await dismissFailedJobs(hubUrl, jobIds);
        const count = res.dismissedCount ?? jobIds.length;
        toast.success(`已忽略 ${count} 条失败任务记录`);
        onRefresh?.();
      } catch (err) {
        toast.error(err instanceof Error ? err.message : "批量忽略失败记录出错");
      } finally {
        setDismissingAllFailed(false);
      }
    },
    [hubUrl, onRefresh],
  );

  return {
    busyId,
    batchApprovingSoftL2,
    retryingJobId,
    dismissingAllFailed,
    replyDraftById,
    setReplyDraftById,
    capturePrefill,
    setCapturePrefill,
    handleResolveApproval,
    handleBatchApproveSoftL2,
    handleAnswerDecision,
    handleDismissDecision,
    handleCancelTakeover,
    handleReviewDraft,
    handleReplyTerminal,
    handleDismissTerminal,
    handleDismissOfflineNode,
    handleRetryJob,
    handleDismissJob,
    handleDismissAllFailedJobs,
  };
}
