import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { toast } from "sonner";
import {
  ChevronDown,
  ChevronUp,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Sparkles,
  Upload,
} from "lucide-react";
import {
  commitWorktreeApi,
  dispatchWorktreeGitChanged,
  fetchWorktreePrStatusApi,
  pushWorktreeApi,
  type WorktreeCommitEntry,
  type WorktreePrStatusResult,
  type WorktreeStatus,
} from "../../lib/api.js";
import { useImeCompositionGuard } from "../../lib/ime.js";
import { useConfirm } from "../ConfirmDialog.js";
import { dispatchInsertComposerRef } from "../conversation/ConversationComposer.js";
import { formatHeaderPrBadgeMeta } from "../conversation/ConversationHeaderGitPill.js";
import { buildBotDiffPrepPrompt } from "./DiffCommitLogDrawer.js";

export interface InspectorGitShipBarProps {
  hubUrl: string;
  nodeId: string;
  worktreePath: string;
  sessionId?: string | null;
  repoName?: string | null;
  branchName?: string | null;
  baseRef: string;
  worktreeStatus: WorktreeStatus | null;
  availableBranches?: readonly string[];
  recentCommits?: readonly WorktreeCommitEntry[];
  /** Optional initial expanded state (defaults to `false` for compact sticky bottom dock). */
  defaultExpanded?: boolean;
  onGitMutated: () => void;
}

/**
 * Extracts clean local branch candidates from available Git refs (deduplicating HEAD and remotes).
 */
export function extractLocalBranchCandidates(
  availableRefs: readonly string[] | undefined,
  currentBranch?: string | null,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (raw?: string | null) => {
    const clean = typeof raw === "string" ? raw.trim() : "";
    if (!clean || clean === "HEAD" || clean.startsWith("origin/") || clean.startsWith("upstream/")) {
      return;
    }
    if (seen.has(clean)) return;
    seen.add(clean);
    out.push(clean);
  };
  add(currentBranch);
  for (const r of availableRefs ?? []) {
    add(r);
  }
  return out;
}

/**
 * Collapsible Git Ship Studio bar inside InspectorDiffPane:
 * - Conventional Commit textarea + "让 Bot 起草" helper + "暂存全部并提交" toggle + Commit button
 * - Confirm-gated non-force Push button
 * - Branch quick-switch & create-branch popover
 * - Live PR status pill
 */
export function InspectorGitShipBar({
  hubUrl,
  nodeId,
  worktreePath,
  sessionId,
  repoName,
  branchName,
  baseRef,
  worktreeStatus,
  availableBranches: _availableBranches,
  recentCommits,
  defaultExpanded = false,
  onGitMutated,
}: InspectorGitShipBarProps) {
  const confirm = useConfirm();
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [commitMessage, setCommitMessage] = useState("");
  const [stageAll, setStageAll] = useState(false);
  const [committing, setCommitting] = useState(false);
  const [pushing, setPushing] = useState(false);
  const [prStatus, setPrStatus] = useState<WorktreePrStatusResult | null>(null);
  const prReqSeqRef = useRef(0);

  const commitIme = useImeCompositionGuard();

  const currentBranch = worktreeStatus?.branch || branchName || "HEAD";
  const stagedCount = worktreeStatus?.stagedCount ?? 0;
  const dirtyCount = worktreeStatus
    ? Array.isArray(worktreeStatus.files)
      ? worktreeStatus.files.length
      : (worktreeStatus.stagedCount ?? 0) +
        (worktreeStatus.unstagedCount ?? 0) +
        (worktreeStatus.untrackedCount ?? 0)
    : 0;
  const ahead = worktreeStatus?.ahead ?? 0;
  const hasUpstream = Boolean(worktreeStatus?.upstream);

  const fileLists = useMemo(() => {
    const stagedFiles: string[] = [];
    const unstagedFiles: string[] = [];
    const untrackedFiles: string[] = [];
    for (const f of worktreeStatus?.files ?? []) {
      if (f.untracked) {
        untrackedFiles.push(f.path);
      } else {
        if (f.stagedStatus.trim().length > 0) stagedFiles.push(f.path);
        if (f.unstagedStatus.trim().length > 0) unstagedFiles.push(f.path);
      }
    }
    return { stagedFiles, unstagedFiles, untrackedFiles };
  }, [worktreeStatus]);

  const loadPrStatus = useCallback(async () => {
    const seq = ++prReqSeqRef.current;
    try {
      const res = await fetchWorktreePrStatusApi(hubUrl, nodeId, worktreePath);
      if (seq !== prReqSeqRef.current) return;
      setPrStatus(res);
    } catch {
      if (seq !== prReqSeqRef.current) return;
      setPrStatus(null);
    }
  }, [hubUrl, nodeId, worktreePath]);

  useEffect(() => {
    setPrStatus(null);
    void loadPrStatus();
  }, [nodeId, worktreePath, currentBranch, loadPrStatus]);

  const canCommit =
    commitMessage.trim().length > 0 &&
    !committing &&
    (stageAll ? dirtyCount > 0 : stagedCount > 0);

  const handleCommit = async () => {
    if (!canCommit) return;
    setCommitting(true);
    try {
      const res = await commitWorktreeApi(hubUrl, nodeId, {
        worktreePath,
        message: commitMessage.trim(),
        ...(stageAll ? { stageAll: true } : {}),
      });
      setCommitMessage("");
      toast.success(`已提交 ${res.shortSha} (${res.branch})`);
      dispatchWorktreeGitChanged({ nodeId, worktreePath });
      onGitMutated();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "提交失败");
    } finally {
      setCommitting(false);
    }
  };

  const handlePush = async () => {
    if (pushing) return;
    const branchLabel = currentBranch || "当前分支";
    const ok = await confirm({
      title: `推送分支 ${branchLabel} 到远端？`,
      description: hasUpstream
        ? `将以安全模式执行 git push origin ${branchLabel}（严格禁止 --force / 强制推送）。`
        : `当前分支尚未设置上游追踪，将执行 git push -u origin ${branchLabel}（严格禁止 --force / 强制推送）。`,
      confirmLabel: "确认推送",
      cancelLabel: "取消",
    });
    if (!ok) return;

    setPushing(true);
    try {
      const res = await pushWorktreeApi(hubUrl, nodeId, {
        worktreePath,
        remote: "origin",
        ...(currentBranch && currentBranch !== "HEAD" ? { branch: currentBranch } : {}),
        setUpstream: !hasUpstream,
      });
      toast.success(`已推送 ${res.branch} 到 ${res.remote}`);
      dispatchWorktreeGitChanged({ nodeId, worktreePath });
      onGitMutated();
      void loadPrStatus();
    } catch (err) {
      toast.error(err instanceof Error ? err.message : "推送失败");
    } finally {
      setPushing(false);
    }
  };

  const handleBotDraftCommit = () => {
    const promptText = buildBotDiffPrepPrompt({
      kind: "commit",
      repoName,
      branchName: currentBranch,
      baseRef,
      aheadCount: worktreeStatus?.ahead ?? 0,
      behindCount: worktreeStatus?.behind ?? 0,
      stagedFiles: fileLists.stagedFiles,
      unstagedFiles: fileLists.unstagedFiles,
      untrackedFiles: fileLists.untrackedFiles,
      recentCommits,
    });
    const dispatched = dispatchInsertComposerRef({
      text: promptText,
      sessionId: sessionId ?? null,
      mode: "append",
    });
    if (dispatched) {
      toast.success("已填入「起草 Commit Message」提示词到对话输入框");
    }
  };

  const prMeta = formatHeaderPrBadgeMeta(prStatus);

  return (
    <div
      data-testid="git-ship-bar"
      data-expanded={expanded ? "true" : "false"}
      style={{
        borderTop: "1px solid var(--border-hairline)",
        background: "var(--bg-surface)",
        display: "flex",
        flexDirection: "column",
        flexShrink: 0,
        boxShadow: expanded ? "0 -6px 20px rgba(15, 23, 42, 0.08)" : "none",
      }}
    >
      {/* Expanded Commit & Push Drawer (grows upward cleanly above the sticky dock header) */}
      {expanded && (
        <div
          data-testid="git-ship-bar-body"
          style={{
            padding: "8px 10px",
            display: "flex",
            flexDirection: "column",
            gap: 6,
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-surface)",
          }}
        >
          <textarea
            data-testid="git-ship-commit-input"
            className="ui-textarea mono"
            rows={2}
            placeholder="Conventional Commit 信息（如 feat(web): add git ship bar · ⌘/Ctrl+Enter 提交）"
            value={commitMessage}
            onChange={(e) => setCommitMessage(e.target.value)}
            {...commitIme.compositionProps}
            onKeyDown={(e) => {
              if (commitIme.isImeEnterOrComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void handleCommit();
              }
            }}
            style={{
              fontSize: 11.5,
              lineHeight: 1.45,
              padding: "6px 8px",
              resize: "vertical",
              minHeight: 46,
            }}
          />

          <div
            style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              flexWrap: "wrap",
            }}
          >
            <div style={{ display: "inline-flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <label
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  fontSize: 11.5,
                  color: "var(--text-secondary)",
                  cursor: "pointer",
                  userSelect: "none",
                }}
              >
                <input
                  type="checkbox"
                  data-testid="git-ship-stage-all-checkbox"
                  checked={stageAll}
                  onChange={(e) => setStageAll(e.target.checked)}
                />
                <span>暂存全部并提交</span>
              </label>

              <button
                type="button"
                data-testid="git-ship-draft-btn"
                className="ui-btn ui-btn-ghost ui-btn-xs"
                onClick={handleBotDraftCommit}
                title="将当前变更填入对话输入框，让 Bot 起草提交信息"
              >
                <Sparkles size={11} color="var(--accent-primary)" />
                <span>让 Bot 起草</span>
              </button>
            </div>

            <div style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
              <button
                type="button"
                data-testid="git-ship-commit-btn"
                className="ui-btn ui-btn-primary ui-btn-xs"
                disabled={!canCommit}
                onClick={() => void handleCommit()}
                title={
                  !commitMessage.trim()
                    ? "请输入提交信息"
                    : !stageAll && stagedCount === 0
                      ? "请先暂存文件，或勾选「暂存全部并提交」"
                      : "执行安全提交（始终尊重 Git Hooks，绝不跳过校验）"
                }
              >
                {committing ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <GitCommitHorizontal size={11.5} />
                )}
                <span>{committing ? "提交中..." : "Commit"}</span>
              </button>

              <button
                type="button"
                data-testid="git-ship-push-btn"
                className="ui-btn ui-btn-xs"
                disabled={pushing || currentBranch === "HEAD"}
                onClick={() => void handlePush()}
                title={
                  currentBranch === "HEAD"
                    ? "当前处于 Detached HEAD，请先切换或创建分支"
                    : ahead > 0
                      ? `推送领先的 ${ahead} 个提交到远端（需二次确认）`
                      : "安全推送当前分支到远端（需二次确认，禁止强制推送）"
                }
              >
                {pushing ? (
                  <Loader2 size={11} className="animate-spin" />
                ) : (
                  <Upload size={11} />
                )}
                <span>{pushing ? "推送中..." : ahead > 0 ? `Push ↑${ahead}` : "Push"}</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Compact 36px Sticky Bottom Dock Bar */}
      <div
        style={{
          height: 36,
          minHeight: 36,
          padding: "0 var(--inspector-bar-pad-x, 10px)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          background: "var(--bg-subtle)",
          flexWrap: "nowrap",
          overflow: "hidden",
        }}
      >
        <div
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 6,
            minWidth: 0,
            overflow: "hidden",
            whiteSpace: "nowrap",
            fontSize: 11.5,
          }}
        >
          <GitCommitHorizontal size={12.5} color="var(--accent-primary)" style={{ flexShrink: 0 }} />
          <span style={{ fontWeight: 600, color: "var(--text-primary)", flexShrink: 0 }}>
            Git 交付
          </span>
          <span
            className="mono"
            style={{
              fontSize: 11,
              color: "var(--text-muted)",
              overflow: "hidden",
              textOverflow: "ellipsis",
            }}
          >
            · 已暂存 {stagedCount} / 变更 {dirtyCount}
          </span>
          {prMeta && (
            <a
              href={prMeta.url}
              target="_blank"
              rel="noopener noreferrer"
              data-testid="git-ship-pr-pill"
              className="mono"
              title={prMeta.title}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 3,
                height: 20,
                padding: "0 6px",
                borderRadius: 999,
                fontSize: 10,
                fontWeight: 600,
                textDecoration: "none",
                color: prMeta.color,
                background: prMeta.background,
                border: "1px solid var(--border-hairline)",
                flexShrink: 0,
              }}
            >
              <GitPullRequest size={10} />
              <span>{prMeta.label}</span>
            </a>
          )}
        </div>

        <button
          type="button"
          data-testid="git-ship-bar-toggle"
          className={`ui-btn ui-btn-xs ${expanded ? "ui-btn-selected" : "ui-btn-ghost"}`}
          onClick={() => setExpanded((v) => !v)}
          style={{ flexShrink: 0, gap: 4, whiteSpace: "nowrap" }}
        >
          <span>{expanded ? "收起交付面板" : "展开 Commit / Push"}</span>
          {expanded ? <ChevronDown size={12} /> : <ChevronUp size={12} />}
        </button>
      </div>
    </div>
  );
}
