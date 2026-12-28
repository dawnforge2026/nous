import { useCallback, useEffect, useRef, useState } from "react";
import { GitBranch, GitPullRequest } from "lucide-react";
import {
  fetchWorktreePrStatusApi,
  fetchWorktreeStatusApi,
  WORKTREE_GIT_CHANGED_EVENT,
  type WorktreeGitChangedDetail,
  type WorktreePrStatusResult,
  type WorktreeStatus,
} from "../../lib/api.js";

export interface ConversationHeaderGitPillProps {
  hubUrl?: string;
  nodeId: string;
  nodeOnline?: boolean;
  worktreePath?: string | null;
  fallbackBranchName?: string | null;
  sessionId: string;
  turnCount: number;
  onOpenDiff: () => void;
}

export function formatHeaderPrBadgeMeta(pr: WorktreePrStatusResult | null): {
  label: string;
  title: string;
  color: string;
  background: string;
  url: string;
} | null {
  if (!pr?.available || !pr.number || !pr.url) return null;
  const state = pr.state ?? "OPEN";
  const isDraft = Boolean(pr.isDraft);
  const checkNote =
    pr.checks && pr.checks.total > 0
      ? ` · Checks ${pr.checks.passed}/${pr.checks.total}${
          pr.checks.failed > 0 ? ` (${pr.checks.failed} failed)` : pr.checks.pending > 0 ? " (pending)" : ""
        }`
      : "";
  const stateText = state === "MERGED" ? "Merged" : state === "CLOSED" ? "Closed" : isDraft ? "Draft" : "Open";

  let color = "var(--status-ok)";
  let background = "color-mix(in srgb, var(--status-ok) 12%, var(--bg-subtle))";
  if (state === "MERGED") {
    color = "var(--accent-primary)";
    background = "var(--accent-soft)";
  } else if (state === "CLOSED" || isDraft) {
    color = "var(--text-muted)";
    background = "var(--bg-subtle)";
  } else if (pr.checks?.conclusion === "failing") {
    color = "var(--status-danger)";
    background = "var(--status-danger-bg)";
  } else if (pr.checks?.conclusion === "pending") {
    color = "var(--status-warn)";
    background = "var(--status-warn-bg)";
  }

  return {
    label: `PR #${pr.number}${isDraft && state === "OPEN" ? " Draft" : state === "MERGED" ? " Merged" : ""}`,
    title: `PR #${pr.number} (${stateText})${pr.title ? `: ${pr.title}` : ""}${checkNote} — 点击在新标签打开`,
    color,
    background,
    url: pr.url,
  };
}

/**
 * Compact live Git branch / dirty / ahead-behind / PR status pill for ConversationHeader.
 * Refreshes strictly on session switch, turn completion, or Git mutation events — zero polling storm.
 */
export function ConversationHeaderGitPill({
  hubUrl,
  nodeId,
  nodeOnline,
  worktreePath,
  fallbackBranchName,
  sessionId,
  turnCount,
  onOpenDiff,
}: ConversationHeaderGitPillProps) {
  const [status, setStatus] = useState<WorktreeStatus | null>(null);
  const [prStatus, setPrStatus] = useState<WorktreePrStatusResult | null>(null);
  const reqSeqRef = useRef(0);

  const refresh = useCallback(async () => {
    if (!hubUrl || !worktreePath || !nodeId || nodeOnline === false) return;
    const seq = ++reqSeqRef.current;
    const [statusRes, prRes] = await Promise.allSettled([
      fetchWorktreeStatusApi(hubUrl, nodeId, worktreePath),
      fetchWorktreePrStatusApi(hubUrl, nodeId, worktreePath),
    ]);
    if (seq !== reqSeqRef.current) return;
    if (statusRes.status === "fulfilled") {
      setStatus(statusRes.value);
    }
    if (prRes.status === "fulfilled") {
      setPrStatus(prRes.value);
    }
  }, [hubUrl, nodeId, nodeOnline, worktreePath]);

  // Reset cached live status on session/worktree switch, then probe once
  useEffect(() => {
    setStatus(null);
    setPrStatus(null);
    void refresh();
  }, [sessionId, nodeId, worktreePath, refresh]);

  // Refresh cleanly on turn completion (no polling interval)
  const prevTurnCountRef = useRef(turnCount);
  useEffect(() => {
    if (prevTurnCountRef.current === turnCount) return;
    prevTurnCountRef.current = turnCount;
    void refresh();
  }, [turnCount, refresh]);

  // Refresh immediately when Ship Studio stages, commits, discards, checks out, or pushes
  useEffect(() => {
    if (typeof window === "undefined" || !worktreePath) return undefined;
    const handler = (evt: Event) => {
      const detail = (evt as CustomEvent<WorktreeGitChangedDetail>).detail;
      if (!detail) return;
      if (detail.nodeId === nodeId && detail.worktreePath === worktreePath) {
        void refresh();
      }
    };
    window.addEventListener(WORKTREE_GIT_CHANGED_EVENT, handler);
    return () => window.removeEventListener(WORKTREE_GIT_CHANGED_EVENT, handler);
  }, [nodeId, worktreePath, refresh]);

  const branchLabel = status?.branch || fallbackBranchName || (worktreePath ? "HEAD" : null);
  if (!branchLabel) return null;

  const dirtyCount = status
    ? Array.isArray(status.files)
      ? status.files.length
      : (status.stagedCount ?? 0) + (status.unstagedCount ?? 0) + (status.untrackedCount ?? 0)
    : 0;
  const ahead = status?.ahead ?? 0;
  const behind = status?.behind ?? 0;
  const prMeta = formatHeaderPrBadgeMeta(prStatus);

  const branchTooltipParts = [`当前分支: ${branchLabel}`];
  if (dirtyCount > 0) branchTooltipParts.push(`${dirtyCount} 个未提交变更`);
  if (ahead > 0) branchTooltipParts.push(`领先远端 ${ahead} 个提交`);
  if (behind > 0) branchTooltipParts.push(`落后远端 ${behind} 个提交`);
  branchTooltipParts.push("点击打开右侧代码 Diff 与提交面板");

  return (
    <span
      data-testid="header-git-pill"
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 4,
        minWidth: 0,
        maxWidth: 280,
        flexShrink: 2,
      }}
    >
      <button
        type="button"
        data-testid="header-git-branch-btn"
        className="mono"
        onClick={onOpenDiff}
        title={branchTooltipParts.join(" · ")}
        style={{
          border: "1px solid var(--border-hairline)",
          borderRadius: 999,
          background: "var(--bg-subtle)",
          color: "var(--text-secondary)",
          padding: "0px 6px",
          height: 18,
          fontSize: 10.5,
          lineHeight: 1,
          cursor: "pointer",
          display: "inline-flex",
          alignItems: "center",
          gap: 4,
          minWidth: 0,
          maxWidth: prMeta ? 185 : 260,
          overflow: "hidden",
        }}
      >
        <GitBranch size={10} style={{ flexShrink: 0, color: "var(--accent-primary)" }} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {branchLabel}
        </span>
        {dirtyCount > 0 && (
          <span
            data-testid="header-git-dirty-badge"
            style={{ color: "var(--status-warn)", fontWeight: 650, flexShrink: 0 }}
          >
            ~{dirtyCount}
          </span>
        )}
        {ahead > 0 && (
          <span
            data-testid="header-git-ahead-badge"
            style={{ color: "var(--status-ok)", fontWeight: 650, flexShrink: 0 }}
          >
            ↑{ahead}
          </span>
        )}
        {behind > 0 && (
          <span
            data-testid="header-git-behind-badge"
            style={{ color: "var(--status-warn)", fontWeight: 650, flexShrink: 0 }}
          >
            ↓{behind}
          </span>
        )}
      </button>

      {prMeta && (
        <a
          href={prMeta.url}
          target="_blank"
          rel="noopener noreferrer"
          data-testid="header-git-pr-badge"
          className="mono"
          title={prMeta.title}
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 3,
            height: 18,
            padding: "0 6px",
            borderRadius: 999,
            fontSize: 10.5,
            fontWeight: 600,
            lineHeight: 1,
            textDecoration: "none",
            color: prMeta.color,
            background: prMeta.background,
            border: "1px solid var(--border-hairline)",
            flexShrink: 0,
            whiteSpace: "nowrap",
          }}
        >
          <GitPullRequest size={10} style={{ flexShrink: 0 }} />
          <span>{prMeta.label}</span>
        </a>
      )}
    </span>
  );
}
