import { useState } from "react";
import * as Popover from "@radix-ui/react-popover";
import { toast } from "sonner";
import {
  ChevronDown,
  GitCommitHorizontal,
  GitPullRequest,
  Loader2,
  Sparkles,
} from "lucide-react";
import type { WorktreeCommitEntry } from "../../lib/api.js";
import { dispatchInsertComposerRef } from "../conversation/ConversationComposer.js";

export type DiffBotPrepKind = "commit" | "pr";

export function formatRelativeCommitTime(authoredAtMs: number, nowMs = Date.now()): string {
  if (!Number.isFinite(authoredAtMs) || authoredAtMs <= 0) return "";
  const diffSec = Math.max(0, Math.floor((nowMs - authoredAtMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin} 分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr} 小时前`;
  const diffDay = Math.floor(diffHr / 24);
  if (diffDay < 30) return `${diffDay} 天前`;
  const d = new Date(authoredAtMs);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export interface BuildBotDiffPrepPromptInput {
  kind: DiffBotPrepKind;
  repoName?: string | null;
  branchName?: string | null;
  baseRef: string;
  aheadCount?: number;
  behindCount?: number;
  stagedFiles?: readonly string[];
  unstagedFiles?: readonly string[];
  untrackedFiles?: readonly string[];
  recentCommits?: readonly WorktreeCommitEntry[];
}

/**
 * Builds a structured, context-rich prompt asking the active Bot to draft either a
 * Conventional Commit message or a Pull Request description. Designed strictly for
 * composer draft insertion — never auto-dispatched without user review.
 */
export function buildBotDiffPrepPrompt(input: BuildBotDiffPrepPromptInput): string {
  const branchLabel = input.branchName?.trim() || "HEAD";
  const baseLabel = input.baseRef?.trim() || "main";
  const repoLabel = input.repoName?.trim();
  const ahead = Math.max(0, Math.trunc(input.aheadCount ?? 0));
  const behind = Math.max(0, Math.trunc(input.behindCount ?? 0));
  const staged = (input.stagedFiles ?? []).filter(Boolean);
  const unstaged = (input.unstagedFiles ?? []).filter(Boolean);
  const untracked = (input.untrackedFiles ?? []).filter(Boolean);
  const commits = (input.recentCommits ?? []).slice(0, 12);

  const lines: string[] = [];
  if (input.kind === "commit") {
    lines.push("请基于当前 Git 工作区的变更，帮我起草一条清晰规范的 Conventional Commit 提交信息（先给出建议，未经我确认前不要执行 `git commit`）。");
  } else {
    lines.push("请基于当前分支相对基线的改动，帮我起草一份结构清晰的 Pull Request 标题与描述（先给出草稿，未经我确认前不要创建或推送 PR）。");
  }

  lines.push("");
  lines.push("### 当前工作区上下文");
  if (repoLabel) lines.push(`- **仓库**: \`${repoLabel}\``);
  lines.push(`- **分支**: \`${branchLabel}\` (基线 \`${baseLabel}\`，领先 ${ahead} / 落后 ${behind})`);

  if (staged.length > 0) {
    lines.push(`- **已暂存文件 (${staged.length})**:`);
    for (const f of staged.slice(0, 25)) lines.push(`  - \`${f}\``);
    if (staged.length > 25) lines.push(`  - ...及其他 ${staged.length - 25} 个文件`);
  }
  if (unstaged.length > 0) {
    lines.push(`- **未暂存修改 (${unstaged.length})**:`);
    for (const f of unstaged.slice(0, 25)) lines.push(`  - \`${f}\``);
    if (unstaged.length > 25) lines.push(`  - ...及其他 ${unstaged.length - 25} 个文件`);
  }
  if (untracked.length > 0) {
    lines.push(`- **未跟踪文件 (${untracked.length})**:`);
    for (const f of untracked.slice(0, 15)) lines.push(`  - \`${f}\``);
    if (untracked.length > 15) lines.push(`  - ...及其他 ${untracked.length - 15} 个文件`);
  }
  if (staged.length === 0 && unstaged.length === 0 && untracked.length === 0) {
    lines.push("- **工作区状态**: 当前工作区干净（无未提交文件）");
  }

  if (commits.length > 0) {
    lines.push(`- **近期提交 (${commits.length})**:`);
    for (const c of commits) {
      lines.push(`  - \`${c.shortSha}\` ${c.subject} (+${c.insertions}/-${c.deletions})`);
    }
  }

  lines.push("");
  if (input.kind === "commit") {
    lines.push("请输出：\n1. 简洁的 `<type>(<scope>): <subject>` 标题行\n2. 关键变更要点（如有必要）\n3. 若存在未暂存文件，提醒哪些建议一并暂存或拆分提交。");
  } else {
    lines.push("请输出：\n1. PR 标题\n2. **Summary / 背景与目标**\n3. **Key Changes / 核心改动列表**\n4. **Verification / 测试与验证清单**");
  }

  return lines.join("\n");
}

export interface DiffCommitLogDrawerProps {
  commits: readonly WorktreeCommitEntry[];
  totalAhead: number;
  baseRef?: string;
  selectedCommitSha: string | null;
  loading: boolean;
  error: string | null;
  onSelectCommit: (sha: string) => void;
}

export function DiffCommitLogDrawer({
  commits,
  totalAhead,
  baseRef,
  selectedCommitSha,
  loading,
  error,
  onSelectCommit,
}: DiffCommitLogDrawerProps) {
  return (
    <div
      data-testid="diff-commit-log-drawer"
      style={{
        borderBottom: "1px solid var(--border-hairline)",
        background: "var(--bg-subtle)",
        display: "flex",
        flexDirection: "column",
        flexShrink: 0,
      }}
    >
      <div
        style={{
          padding: "6px 12px",
          borderBottom: "1px solid var(--border-hairline)",
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 8,
          fontSize: 11.5,
          color: "var(--text-muted)",
        }}
      >
        <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 600, color: "var(--text-secondary)" }}>
          <GitCommitHorizontal size={12} color="var(--accent-primary)" />
          <span>
            {baseRef && baseRef !== "HEAD"
              ? `相对 ${baseRef} 的提交记录 (${totalAhead})`
              : `分支提交记录 (${commits.length})`}
          </span>
        </span>
        {loading && <Loader2 size={12} className="animate-spin" />}
      </div>

      {error ? (
        <div
          style={{
            padding: "8px 12px",
            fontSize: 12,
            color: "var(--status-danger)",
            background: "var(--status-danger-bg)",
          }}
        >
          {error}
        </div>
      ) : loading && commits.length === 0 ? (
        <div style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: 6 }}>
          <div className="nous-skeleton" style={{ height: 24, width: "100%" }} />
          <div className="nous-skeleton" style={{ height: 24, width: "88%" }} />
        </div>
      ) : commits.length === 0 ? (
        <div style={{ padding: "12px", fontSize: 12, color: "var(--text-muted)", textAlign: "center" }}>
          {baseRef && baseRef !== "HEAD"
            ? `当前分支领先 ${baseRef} 0 个提交。`
            : "当前分支暂无提交记录。"}
        </div>
      ) : (
        <div
          style={{
            maxHeight: 196,
            overflowY: "auto",
            padding: "4px 6px",
            display: "flex",
            flexDirection: "column",
            gap: 2,
          }}
        >
          {commits.map((c) => {
            const isSelected = selectedCommitSha === c.sha;
            const relTime = formatRelativeCommitTime(c.authoredAtMs);
            return (
              <button
                key={c.sha}
                type="button"
                data-testid="diff-commit-row"
                data-commit-sha={c.sha}
                data-selected={isSelected ? "true" : "false"}
                onClick={() => onSelectCommit(c.sha)}
                title={`${c.sha} · ${c.subject}${c.authorName ? ` (${c.authorName})` : ""}`}
                style={{
                  border: isSelected
                    ? "1px solid var(--accent-primary)"
                    : "1px solid transparent",
                  borderRadius: "var(--radius-sm)",
                  background: isSelected ? "var(--accent-soft)" : "transparent",
                  padding: "5px 8px",
                  cursor: "pointer",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  textAlign: "left",
                  color: "var(--text-primary)",
                }}
              >
                <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, flex: 1 }}>
                  <span
                    className="ui-badge mono"
                    style={{
                      fontSize: 10.5,
                      flexShrink: 0,
                      color: isSelected ? "var(--accent-primary)" : "var(--text-secondary)",
                    }}
                  >
                    {c.shortSha}
                  </span>
                  <span
                    style={{
                      fontSize: 12,
                      fontWeight: isSelected ? 600 : 500,
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                      minWidth: 0,
                    }}
                  >
                    {c.subject || "(无提交信息)"}
                  </span>
                </div>

                <div
                  style={{
                    display: "inline-flex",
                    alignItems: "center",
                    gap: 6,
                    flexShrink: 0,
                    fontSize: 10.5,
                  }}
                >
                  <span
                    className="mono"
                    title={`${c.filesChanged} 个文件变更`}
                    style={{ display: "inline-flex", alignItems: "center", gap: 3 }}
                  >
                    <span style={{ color: "var(--status-ok)", fontWeight: 600 }}>+{c.insertions}</span>
                    <span style={{ color: "var(--status-danger)", fontWeight: 600 }}>-{c.deletions}</span>
                  </span>
                  {relTime && (
                    <span style={{ color: "var(--text-faint)", whiteSpace: "nowrap" }}>
                      {relTime}
                    </span>
                  )}
                </div>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}

export interface DiffAskBotPrepMenuProps {
  sessionId?: string | null;
  repoName?: string | null;
  branchName?: string | null;
  baseRef: string;
  aheadCount?: number;
  behindCount?: number;
  stagedFiles?: readonly string[];
  unstagedFiles?: readonly string[];
  untrackedFiles?: readonly string[];
  recentCommits?: readonly WorktreeCommitEntry[];
  disabled?: boolean;
}

export function DiffAskBotPrepMenu({
  sessionId,
  repoName,
  branchName,
  baseRef,
  aheadCount,
  behindCount,
  stagedFiles,
  unstagedFiles,
  untrackedFiles,
  recentCommits,
  disabled = false,
}: DiffAskBotPrepMenuProps) {
  const [open, setOpen] = useState(false);

  const handleInsert = (kind: DiffBotPrepKind) => {
    const promptText = buildBotDiffPrepPrompt({
      kind,
      repoName,
      branchName,
      baseRef,
      aheadCount,
      behindCount,
      stagedFiles,
      unstagedFiles,
      untrackedFiles,
      recentCommits,
    });
    const dispatched = dispatchInsertComposerRef({
      text: promptText,
      sessionId: sessionId ?? null,
      mode: "append",
    });
    setOpen(false);
    if (dispatched) {
      toast.success(
        kind === "commit"
          ? "已填入「起草 Commit Message」提示词（确认后发送）"
          : "已填入「起草 PR 描述」提示词（确认后发送）",
      );
    }
  };

  return (
    <Popover.Root open={open} onOpenChange={setOpen}>
      <Popover.Trigger asChild>
        <button
          type="button"
          data-testid="diff-ask-bot-prep-btn"
          className="ui-btn ui-btn-xs"
          disabled={disabled}
          title="将当前分支与变更上下文填入对话输入框，让 Bot 起草 Commit Message 或 PR 描述（不会自动发送）"
        >
          <Sparkles size={11.5} color="var(--accent-primary)" />
          <span>让 Bot 拟提交 / PR</span>
          <ChevronDown size={11} color="var(--text-muted)" />
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="radix-menu"
          sideOffset={5}
          align="end"
          style={{
            width: 248,
            padding: 6,
            display: "flex",
            flexDirection: "column",
            gap: 3,
            zIndex: 80,
          }}
        >
          <button
            type="button"
            data-testid="diff-prep-commit-btn"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              width: "100%",
              justifyContent: "flex-start",
              padding: "6px 8px",
              height: "auto",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 2,
            }}
            onClick={() => handleInsert("commit")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12 }}>
              <GitCommitHorizontal size={12.5} color="var(--accent-primary)" />
              <span>起草 Commit Message</span>
            </span>
            <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }}>
              附带当前分支与暂存/未暂存文件列表
            </span>
          </button>

          <button
            type="button"
            data-testid="diff-prep-pr-btn"
            className="ui-btn ui-btn-ghost ui-btn-xs"
            style={{
              width: "100%",
              justifyContent: "flex-start",
              padding: "6px 8px",
              height: "auto",
              flexDirection: "column",
              alignItems: "flex-start",
              gap: 2,
            }}
            onClick={() => handleInsert("pr")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontWeight: 600, fontSize: 12 }}>
              <GitPullRequest size={12.5} color="var(--accent-primary)" />
              <span>起草 PR 描述</span>
            </span>
            <span style={{ fontSize: 11, color: "var(--text-muted)", fontWeight: 400 }}>
              汇总分支领先提交、改动清单与验证模板
            </span>
          </button>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
}
