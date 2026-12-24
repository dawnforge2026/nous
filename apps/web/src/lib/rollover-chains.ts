/**
 * Shared v0.7.2 Web core utilities:
 * - Cycle-safe rollover chain folding (`foldRolloverChains`)
 * - Protocol-aligned session status metadata (`SESSION_STATUS_META`)
 * - Human-readable durations & relative times (`formatDurationHuman`, `formatRelativeTime`)
 * - Title sanitization & identifier-safe Markdown stripping (`sanitizeSessionTitle`, `stripMarkdownSummary`)
 * - Quick-reply option extraction (`extractQuickReplyOptions`)
 */

export type SessionStatusValue =
  | "idle"
  | "running"
  | "awaiting_approval"
  | "checkpointing"
  | "paused"
  | "interrupted_unknown"
  | "closed";

export interface SessionStatusMeta {
  status: SessionStatusValue;
  label: string;
  shortLabel: string;
  dotClass: "online" | "running" | "warn" | "offline" | "danger";
  badgeClass: "" | "ui-badge-ok" | "ui-badge-warn" | "ui-badge-danger" | "ui-badge-accent";
  isTerminal: boolean;
  isAttention: boolean;
}

/**
 * Strictly aligned with `@nous/protocol` `SessionStatusSchema`:
 * `idle | running | awaiting_approval | checkpointing | paused | interrupted_unknown | closed`.
 * - `closed` is ALWAYS neutral muted gray (`dotClass: "offline"`, NEVER green!).
 * - `interrupted_unknown` is amber/red danger attention (`dotClass: "danger"`).
 */
export const SESSION_STATUS_META: Record<SessionStatusValue, SessionStatusMeta> = {
  idle: {
    status: "idle",
    label: "空闲",
    shortLabel: "空闲",
    dotClass: "online",
    badgeClass: "ui-badge-ok",
    isTerminal: false,
    isAttention: false,
  },
  running: {
    status: "running",
    label: "执行中",
    shortLabel: "运行",
    dotClass: "running",
    badgeClass: "ui-badge-accent",
    isTerminal: false,
    isAttention: false,
  },
  awaiting_approval: {
    status: "awaiting_approval",
    label: "待审批",
    shortLabel: "待审批",
    dotClass: "warn",
    badgeClass: "ui-badge-warn",
    isTerminal: false,
    isAttention: true,
  },
  checkpointing: {
    status: "checkpointing",
    label: "保存快照中",
    shortLabel: "快照",
    dotClass: "running",
    badgeClass: "ui-badge-accent",
    isTerminal: false,
    isAttention: false,
  },
  paused: {
    status: "paused",
    label: "已暂停",
    shortLabel: "暂停",
    dotClass: "warn",
    badgeClass: "ui-badge-warn",
    isTerminal: false,
    isAttention: false,
  },
  interrupted_unknown: {
    status: "interrupted_unknown",
    label: "异常中断",
    shortLabel: "中断",
    dotClass: "danger",
    badgeClass: "ui-badge-danger",
    isTerminal: false,
    isAttention: true,
  },
  closed: {
    status: "closed",
    label: "已结束",
    shortLabel: "已结束",
    dotClass: "offline",
    badgeClass: "",
    isTerminal: true,
    isAttention: false,
  },
};

export function getSessionStatusMeta(status?: string | null): SessionStatusMeta {
  const key = (status ?? "").trim() as SessionStatusValue;
  if (key in SESSION_STATUS_META) {
    return SESSION_STATUS_META[key];
  }
  return {
    status: "closed",
    label: status?.trim() || "未知",
    shortLabel: status?.trim() || "未知",
    dotClass: "offline",
    badgeClass: "",
    isTerminal: false,
    isAttention: false,
  };
}

export interface RolloverChainableSession {
  id: string;
  rolledOverTo?: string | null;
  updatedAt?: number;
  createdAt?: number;
}

export interface FoldedSessionChain<T extends RolloverChainableSession> {
  /** Latest (tail) session segment in the chain (`Sk`). */
  latest: T;
  /** Ordered segments from earliest root `S1` to latest `Sk`. */
  segments: T[];
  /** Number of segments in this logical chain (`segments.length`). */
  segmentCount: number;
  /** Ordered IDs of all segments in this logical chain. */
  allIds: string[];
  /** ID of the first (earliest) segment `S1`. */
  rootId: string;
}

/**
 * Collapses rollover chains `[S1 -> S2 -> ... -> Sk]` connected via `rolledOverTo`
 * into 1 logical session entry showing `Sk` + `k 段` metadata.
 * - Strictly cycle-safe (handles self-links and arbitrary cycles cleanly).
 * - Handles partial chains where an intermediate or successor session is filtered out.
 * - Preserves the relative order of `latest` sessions from the input array.
 */
export function foldRolloverChains<T extends RolloverChainableSession>(
  sessions: readonly T[],
): FoldedSessionChain<T>[] {
  if (sessions.length === 0) return [];

  const byId = new Map<string, T>();
  const indexById = new Map<string, number>();
  for (let i = 0; i < sessions.length; i++) {
    const s = sessions[i]!;
    if (!byId.has(s.id)) {
      byId.set(s.id, s);
      indexById.set(s.id, i);
    }
  }

  // Track which sessions have an incoming `rolledOverTo` pointer inside the visible set.
  const hasIncoming = new Set<string>();
  for (const s of byId.values()) {
    const target = s.rolledOverTo?.trim();
    if (target && target !== s.id && byId.has(target)) {
      hasIncoming.add(target);
    }
  }

  const assigned = new Set<string>();
  const chains: Array<{ chain: FoldedSessionChain<T>; orderIndex: number }> = [];

  const walkFrom = (start: T) => {
    if (assigned.has(start.id)) return;
    const segments: T[] = [];
    const localVisited = new Set<string>();
    let curr: T | undefined = start;

    while (curr && !localVisited.has(curr.id) && !assigned.has(curr.id)) {
      localVisited.add(curr.id);
      assigned.add(curr.id);
      segments.push(curr);

      const nextId = curr.rolledOverTo?.trim();
      if (!nextId || !byId.has(nextId)) break;
      curr = byId.get(nextId);
    }

    if (segments.length === 0) return;
    const root = segments[0]!;
    const latest = segments[segments.length - 1]!;
    chains.push({
      chain: {
        latest,
        segments,
        segmentCount: segments.length,
        allIds: segments.map((seg) => seg.id),
        rootId: root.id,
      },
      orderIndex: indexById.get(latest.id) ?? Number.MAX_SAFE_INTEGER,
    });
  };

  // 1. Walk all true roots (no incoming predecessor), oldest first so canonical chain claims shared targets.
  const roots = [...byId.values()]
    .filter((s) => !hasIncoming.has(s.id))
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));
  for (const root of roots) {
    walkFrom(root);
  }

  // 2. Any remaining unassigned nodes belong to a pure cycle; walk them oldest-first safely.
  if (assigned.size < byId.size) {
    const remaining = [...byId.values()]
      .filter((s) => !assigned.has(s.id))
      .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || (indexById.get(a.id) ?? 0) - (indexById.get(b.id) ?? 0));
    for (const node of remaining) {
      walkFrom(node);
    }
  }

  chains.sort((a, b) => a.orderIndex - b.orderIndex);
  return chains.map((item) => item.chain);
}

/**
 * Formats durations cleanly for humans (`ms` / `s` / `14m 18s` / `1h 12m`).
 * Eliminates raw unreadable values like `858.1s` or `57060000ms`.
 */
export function formatDurationHuman(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) {
    const rounded = Math.round((ms / 1000) * 10) / 10;
    if (rounded >= 60) return "1m";
    return Number.isInteger(rounded) ? `${rounded}s` : `${rounded.toFixed(1)}s`;
  }
  const totalSec = Math.floor(ms / 1000);
  if (totalSec < 3600) {
    const minutes = Math.floor(totalSec / 60);
    const seconds = totalSec % 60;
    return seconds > 0 ? `${minutes}m ${seconds}s` : `${minutes}m`;
  }
  const hours = Math.floor(totalSec / 3600);
  const minutes = Math.floor((totalSec % 3600) / 60);
  return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`;
}

/**
 * Formats a timestamp relative to `now` in Chinese.
 * Always returns `"刚刚"` for `< 60s` (NEVER `"0 分钟前"`!).
 */
export function formatRelativeTime(ts: number, now = Date.now()): string {
  if (!Number.isFinite(ts) || ts <= 0) return "刚刚";
  const diffSec = Math.max(0, Math.floor((now - ts) / 1000));
  if (diffSec < 60) return "刚刚";
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)} 分钟前`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)} 小时前`;
  return `${Math.floor(diffSec / 86400)} 天前`;
}

/**
 * Strips Markdown formatting into a clean single-line summary while protecting
 * code identifiers containing underscores (e.g. `snake_case_id`, `nous_bot_delegate`)
 * via word-boundary regex `(?<!\w)_([^_]+)_(?!\w)`.
 */
export function stripMarkdownSummary(md: string, maxChars?: number): string {
  if (!md) return "";
  let s = md.replace(/\r\n/g, "\n");
  // Remove HTML comments and card tags
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<\/?card\b[^>]*>/gi, " ");
  // Remove fenced code delimiters while keeping inner text compact
  s = s.replace(/```[a-zA-Z0-9_+-]*[ \t]*\n?/g, " ");
  // Images and links
  s = s.replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  // Inline code backticks
  s = s.replace(/`([^`]+)`/g, "$1");
  // Line-level block syntax (headings, blockquotes, list bullets, horizontal rules)
  s = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      if (/^[-*_]{3,}$/.test(l)) return "";
      let prev = "";
      while (prev !== l) {
        prev = l;
        l = l.replace(/^(?:#{1,6}\s+|>\s*|[-*+]\s+(?:\[[ xX]\]\s+)?|\d+\.\s+)/, "");
      }
      // Strip table cell separators cleanly
      if (/^\|[\s:-]+\|$/.test(l)) return "";
      if (l.startsWith("|") && l.endsWith("|")) {
        l = l
          .slice(1, -1)
          .split("|")
          .map((cell) => cell.trim())
          .filter(Boolean)
          .join(" · ");
      }
      return l.trim();
    })
    .filter(Boolean)
    .join(" ");

  // Emphasis & strikethrough — word-boundary underscore protection preserves `snake_case_id`!
  s = s.replace(/\*\*([^*]+)\*\*/g, "$1");
  s = s.replace(/(?<!\w)__([^_]+)__(?!\w)/g, "$1");
  s = s.replace(/(?<!\*)\*([^*\n]+)\*(?!\*)/g, "$1");
  s = s.replace(/(?<!\w)_([^_\n]+)_(?!\w)/g, "$1");
  s = s.replace(/~~([^~]+)~~/g, "$1");
  // Clean remaining stray markdown markers (NOT underscores!)
  s = s.replace(/[`~]+/g, "");
  s = s.replace(/\s+/g, " ").trim();

  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && s.length > maxChars) {
    return `${s.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return s;
}

/**
 * Cleans machine wrapper shells (`<card title="...">`, `[TIER:*]`, `[turn:...]`,
 * `【来自主人飞书私聊...】`, execution notes, HTML comments, Markdown syntax) into a
 * readable single-line session title while preserving `snake_case_id` identifiers.
 */
export function sanitizeSessionTitle(raw: string, maxChars?: number): string {
  if (!raw) return "";
  const cardTitleMatch = /<card\b[^>]*\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(raw);
  const fallbackCardTitle = (cardTitleMatch?.[1] ?? cardTitleMatch?.[2] ?? "").trim();

  let s = raw.replace(/\r\n/g, "\n");
  s = s.replace(/<!--[\s\S]*?-->/g, " ");
  s = s.replace(/<\/?card\b[^>]*>/gi, " ");
  s = s.replace(/[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*?[）)]/g, " ");
  s = s.replace(/[（(]\s*(?:执行说明|系统说明|桥接说明|回复规范)\s*[:：][\s\S]*$/g, " ");
  s = s.replace(/\(\s*Execution\s+(?:note|instructions?)\s*[:：][\s\S]*?\)/gi, " ");
  s = s.replace(/(?:^|\n)\s*执行说明\s*[:：][\s\S]*$/g, "");

  let prev = "";
  while (prev !== s) {
    prev = s;
    s = s.replace(/^\s*\[TIER:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[turn:[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*\[CHILD_REPORT[^\]]*\]\s*/i, "");
    s = s.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
    s = s.replace(/^\s*\[From\s+[^\]]+\]\s*[:：]?\s*/i, "");
  }
  s = s.replace(/\[(?:TIER|turn):[^\]]*\]/gi, " ");

  const firstLine = s
    .split("\n")
    .map((line) => {
      let l = line.trim();
      let lp = "";
      while (lp !== l) {
        lp = l;
        l = l.replace(/^\s*【来自[^】]*】\s*[:：]?\s*/u, "");
        l = l.replace(/^(?:消息内容|用户消息|正文)[:：]\s*/, "");
      }
      return stripMarkdownSummary(l);
    })
    .find((line) => line.length > 0);

  let compact = firstLine ?? "";
  if (!compact && fallbackCardTitle) {
    compact = stripMarkdownSummary(fallbackCardTitle);
  }
  if (!compact) return "";

  if (typeof maxChars === "number" && Number.isFinite(maxChars) && maxChars > 0 && compact.length > maxChars) {
    return `${compact.slice(0, Math.max(1, Math.trunc(maxChars) - 1)).trimEnd()}…`;
  }
  return compact;
}

export interface ExtractedQuickReplyOptions {
  cleanedMarkdown: string;
  options: string[];
}

const OPTIONS_DIRECTIVE_RE = /\[OPTIONS\s*[:：]\s*([^\]\r\n]+)\]/gi;

/**
 * Extracts `[OPTIONS: A | B | C]` quick-reply directives from assistant Markdown
 * (ignoring anything inside fenced code blocks) and returns both the cleaned Markdown
 * and the deduplicated list of clickable option labels.
 */
export function extractQuickReplyOptions(markdown: string): ExtractedQuickReplyOptions {
  if (!markdown || !/\[OPTIONS\s*[:：]/i.test(markdown)) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  // Split by fenced code blocks so `[OPTIONS: ...]` inside code examples is never touched.
  const parts = markdown.split(/(```[\s\S]*?```)/g);
  const collected: string[] = [];
  const seen = new Set<string>();

  const cleanedParts = parts.map((part, idx) => {
    // Odd indices are fenced code blocks
    if (idx % 2 === 1) return part;
    return part.replace(OPTIONS_DIRECTIVE_RE, (fullMatch, inner: string) => {
      const candidates = inner
        .split(/[|｜]/)
        .map((item) => item.trim())
        .filter((item) => item.length > 0);
      if (candidates.length === 0) return fullMatch;
      for (const opt of candidates) {
        if (!seen.has(opt) && collected.length < 12) {
          seen.add(opt);
          collected.push(opt);
        }
      }
      return "";
    });
  });

  if (collected.length === 0) {
    return { cleanedMarkdown: markdown, options: [] };
  }

  const cleanedMarkdown = cleanedParts
    .join("")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trimEnd();

  return { cleanedMarkdown, options: collected };
}
