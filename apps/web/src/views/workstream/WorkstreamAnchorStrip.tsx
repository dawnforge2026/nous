import { memo, useCallback, useMemo, useState } from "react";
import { toast } from "sonner";
import {
  Check,
  Clock,
  Copy,
  ExternalLink,
  FileText,
  GitBranch,
  Hash,
  MessageSquare,
  Tag,
} from "lucide-react";
import type { WorkstreamRecord } from "../../lib/api.js";
import { copyTextToClipboard } from "../../lib/platform.js";
import { formatRelativeTime } from "../../lib/rollover-chains.js";
import {
  extractWorkstreamAnchors,
  type ExtractedWorkstreamAnchors,
} from "./anchor-extractor.js";

export interface WorkstreamAnchorChipsProps {
  anchors: ExtractedWorkstreamAnchors;
  maxVersions?: number;
  maxTickets?: number;
  maxLinks?: number;
  compact?: boolean;
  interactive?: boolean;
}

/**
 * Reusable Craft 3.0 anchor chip cluster (versions, tickets/PRs, safe external links).
 * Supports read-only display (inside clickable Kanban cards / Dense List rows) or full
 * interactive copy/open controls (inside Anchor Strip & Quick Peek Drawer).
 */
export const WorkstreamAnchorChips = memo(function WorkstreamAnchorChips({
  anchors,
  maxVersions = 4,
  maxTickets = 6,
  maxLinks = 4,
  compact = false,
  interactive = true,
}: WorkstreamAnchorChipsProps) {
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const handleCopy = useCallback(async (key: string, value: string, label: string) => {
    const ok = await copyTextToClipboard(value);
    if (ok) {
      setCopiedKey(key);
      toast.success(`已复制 ${label}`);
      window.setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1500);
    } else {
      toast.error("复制失败");
    }
  }, []);

  const visibleVersions = anchors.versions.slice(0, maxVersions);
  const visibleTickets = anchors.tickets.slice(0, maxTickets);
  const visibleLinks = anchors.links.slice(0, maxLinks);

  if (visibleVersions.length === 0 && visibleTickets.length === 0 && visibleLinks.length === 0) {
    return null;
  }

  return (
    <div
      className={`v2-ws-anchor-chips${compact ? " v2-ws-anchor-chips--compact" : ""}`}
      data-testid={interactive ? "workstream-anchor-chips" : undefined}
    >
      {visibleVersions.map((ver) => {
        const key = `ver:${ver.label}`;
        if (!interactive) {
          return (
            <span key={key} className="v2-ws-anchor-chip v2-ws-anchor-chip--version" title={ver.label}>
              <Tag size={10} />
              <span>{ver.label}</span>
            </span>
          );
        }
        const isCopied = copiedKey === key;
        return (
          <button
            key={key}
            type="button"
            className="v2-ws-anchor-chip v2-ws-anchor-chip--version v2-ws-anchor-chip--btn"
            data-testid={`workstream-anchor-version-${ver.label}`}
            title={`点击复制版本号 ${ver.copyValue}`}
            onClick={(e) => {
              e.stopPropagation();
              void handleCopy(key, ver.copyValue, ver.label);
            }}
          >
            {isCopied ? <Check size={10.5} /> : <Tag size={10.5} />}
            <span>{ver.label}</span>
          </button>
        );
      })}

      {visibleTickets.map((ticket) => {
        const key = `ticket:${ticket.label}`;
        if (!interactive) {
          return (
            <span key={key} className="v2-ws-anchor-chip v2-ws-anchor-chip--ticket" title={ticket.label}>
              <Hash size={10} />
              <span>{ticket.label}</span>
            </span>
          );
        }
        const isCopied = copiedKey === key;
        return (
          <button
            key={key}
            type="button"
            className="v2-ws-anchor-chip v2-ws-anchor-chip--ticket v2-ws-anchor-chip--btn"
            data-testid={`workstream-anchor-ticket-${ticket.label}`}
            title={`点击复制关联编号 ${ticket.copyValue}`}
            onClick={(e) => {
              e.stopPropagation();
              void handleCopy(key, ticket.copyValue, ticket.label);
            }}
          >
            {isCopied ? <Check size={10.5} /> : <Hash size={10.5} />}
            <span>{ticket.label}</span>
          </button>
        );
      })}

      {visibleLinks.map((link) => {
        const key = `link:${link.url}`;
        if (!interactive) {
          return (
            <span
              key={key}
              className="v2-ws-anchor-chip v2-ws-anchor-chip--link"
              title={`${link.label} (${link.url})`}
            >
              <ExternalLink size={10} />
              <span className="v2-ws-anchor-chip-label">{link.label}</span>
            </span>
          );
        }
        const isCopied = copiedKey === key;
        return (
          <span
            key={key}
            className="v2-ws-anchor-link-pill"
            data-testid="workstream-anchor-link"
          >
            <a
              href={link.url}
              target="_blank"
              rel="noopener noreferrer"
              className="v2-ws-anchor-link-a"
              title={`打开外部链接：${link.url}`}
              onClick={(e) => e.stopPropagation()}
            >
              <ExternalLink size={10.5} style={{ flexShrink: 0 }} />
              <span className="v2-ws-anchor-chip-label">{link.label}</span>
            </a>
            <button
              type="button"
              className="v2-ws-anchor-link-copy"
              aria-label={`复制链接 ${link.label}`}
              title={`复制链接：${link.url}`}
              onClick={(e) => {
                e.stopPropagation();
                void handleCopy(key, link.url, link.label);
              }}
            >
              {isCopied ? <Check size={10} /> : <Copy size={10} />}
            </button>
          </span>
        );
      })}
    </div>
  );
});

export interface WorkstreamAnchorStripProps {
  workstream: WorkstreamRecord;
  sessionCount: number;
  docCount: number;
  worktreeCount: number;
}

/**
 * Compact persistent Anchor Strip placed directly beneath `WorkstreamView`'s topbar
 * (above the 6 Radix sub-tabs) so extracted versions, tickets, external links, and
 * staleness/operational counters stay visible across every sub-tab.
 */
export const WorkstreamAnchorStrip = memo(function WorkstreamAnchorStrip({
  workstream,
  sessionCount,
  docCount,
  worktreeCount,
}: WorkstreamAnchorStripProps) {
  const anchors = useMemo(
    () => extractWorkstreamAnchors(workstream),
    [
      workstream.title,
      workstream.briefMd,
      workstream.closureSummary,
      workstream.tags,
      workstream.createdAt,
      workstream.updatedAt,
    ],
  );

  const isArchived = workstream.status === "archived";

  return (
    <div
      className="v2-ws-anchor-strip"
      data-testid="workstream-anchor-strip"
      aria-label="需求关键锚点与元信息"
    >
      <div className="v2-ws-anchor-strip-left">
        {anchors.hasAnyAnchor ? (
          <WorkstreamAnchorChips anchors={anchors} interactive />
        ) : (
          <span className="v2-ws-anchor-strip-empty">
            暂无外部锚点（在标题或背景中添加 `#123`、`v1.0.0` 或 Markdown 链接即可自动提取）
          </span>
        )}
      </div>

      <div className="v2-ws-anchor-strip-meta">
        <span
          className="v2-ws-anchor-meta-item"
          title="逻辑会话数 / 文档数 / 活跃 Worktrees"
        >
          <MessageSquare size={11} />
          <span>{sessionCount}</span>
          <span className="v2-ws-anchor-meta-sep">·</span>
          <FileText size={11} />
          <span>{docCount}</span>
          <span className="v2-ws-anchor-meta-sep">·</span>
          <GitBranch size={11} />
          <span>{worktreeCount}</span>
        </span>
        <span
          className={`v2-ws-anchor-meta-item${!isArchived && anchors.isStale ? " v2-ws-anchor-meta-item--stale" : ""}`}
          title={
            anchors.stayDays > 0
              ? `距上次更新已 ${anchors.stayDays} 天`
              : `更新于 ${formatRelativeTime(workstream.updatedAt)}`
          }
        >
          <Clock size={11} />
          <span>
            {anchors.stayDays > 0
              ? `停留 ${anchors.stayDays} 天`
              : formatRelativeTime(workstream.updatedAt)}
          </span>
        </span>
      </div>
    </div>
  );
});
