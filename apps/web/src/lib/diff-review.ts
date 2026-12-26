import { normalizeHubCacheKey } from "./hub-switch-cache.js";

export type DiffReviewSide = "old" | "new";
export type DiffReviewDispatchMode = "turn" | "steer";

export interface DiffReviewComment {
  id: string;
  sessionId: string;
  filePath: string;
  oldFilePath?: string;
  fileLang: string;
  side: DiffReviewSide;
  startLine: number;
  endLine: number;
  codeSnippet: string;
  body: string;
  createdAt: number;
  updatedAt: number;
}

export interface DiffExtendDataForFile {
  oldFile: Record<string, { data: DiffReviewComment[] }>;
  newFile: Record<string, { data: DiffReviewComment[] }>;
}

const STORAGE_PREFIX = "nous_diff_review_comments_v1";
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function diffReviewStorageKey(hubUrl: string | undefined, sessionId: string): string {
  const normalizedHub = normalizeHubCacheKey(hubUrl ?? "");
  return `${STORAGE_PREFIX}::${normalizedHub}::${sessionId.trim()}`;
}

function getSessionStorageSafe(): Storage | null {
  try {
    if (typeof window === "undefined" || !window.sessionStorage) return null;
    return window.sessionStorage;
  } catch {
    return null;
  }
}

function sanitizeStoredComment(raw: unknown): DiffReviewComment | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj.id !== "string" ||
    !obj.id.trim() ||
    typeof obj.sessionId !== "string" ||
    !obj.sessionId.trim() ||
    typeof obj.filePath !== "string" ||
    !obj.filePath.trim() ||
    typeof obj.body !== "string" ||
    !obj.body.trim()
  ) {
    return null;
  }
  const side: DiffReviewSide | null =
    obj.side === "old" ? "old" : obj.side === "new" ? "new" : null;
  if (!side) return null;

  const rawStart = Number(obj.startLine);
  const rawEnd = Number(obj.endLine);
  if (!Number.isFinite(rawStart) || !Number.isFinite(rawEnd) || rawStart < 1 || rawEnd < 1) {
    return null;
  }
  const startLine = Math.floor(Math.min(rawStart, rawEnd));
  const endLine = Math.floor(Math.max(rawStart, rawEnd));
  const createdAt = Number.isFinite(Number(obj.createdAt)) ? Number(obj.createdAt) : Date.now();
  const updatedAt = Number.isFinite(Number(obj.updatedAt)) ? Number(obj.updatedAt) : createdAt;

  return {
    id: obj.id,
    sessionId: obj.sessionId,
    filePath: obj.filePath,
    ...(typeof obj.oldFilePath === "string" && obj.oldFilePath.trim()
      ? { oldFilePath: obj.oldFilePath }
      : {}),
    fileLang: typeof obj.fileLang === "string" ? obj.fileLang : "plaintext",
    side,
    startLine,
    endLine,
    codeSnippet: typeof obj.codeSnippet === "string" ? obj.codeSnippet : "",
    body: obj.body,
    createdAt,
    updatedAt,
  };
}

export function loadDiffReviewComments(
  hubUrl: string | undefined,
  sessionId: string | null | undefined,
): DiffReviewComment[] {
  const cleanSessionId = sessionId?.trim();
  if (!cleanSessionId) return [];
  const storage = getSessionStorageSafe();
  if (!storage) return [];
  try {
    const raw = storage.getItem(diffReviewStorageKey(hubUrl, cleanSessionId));
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const result: DiffReviewComment[] = [];
    for (const item of parsed) {
      const clean = sanitizeStoredComment(item);
      if (clean && clean.sessionId === cleanSessionId) {
        result.push(clean);
      }
    }
    return result;
  } catch {
    return [];
  }
}

export function saveDiffReviewComments(
  hubUrl: string | undefined,
  sessionId: string | null | undefined,
  comments: readonly DiffReviewComment[],
): void {
  const cleanSessionId = sessionId?.trim();
  if (!cleanSessionId) return;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  const key = diffReviewStorageKey(hubUrl, cleanSessionId);
  try {
    if (comments.length === 0) {
      storage.removeItem(key);
    } else {
      storage.setItem(key, JSON.stringify(comments));
    }
  } catch {
    // Ignore QuotaExceededError / private browsing storage errors
  }
}

export function clearDiffReviewComments(
  hubUrl: string | undefined,
  sessionId: string | null | undefined,
): void {
  const cleanSessionId = sessionId?.trim();
  if (!cleanSessionId) return;
  const storage = getSessionStorageSafe();
  if (!storage) return;
  try {
    storage.removeItem(diffReviewStorageKey(hubUrl, cleanSessionId));
  } catch {
    // Ignore storage removal errors
  }
}

/**
 * Extracts lines matching `[startLine..endLine]` on `side` directly from unified diff hunks
 * (preserving leading `+` / `-` / ` ` markers), independent of Unified/Split render mode or
 * whether the file card is collapsed.
 */
export function extractDiffCodeSnippet(
  hunks: readonly string[],
  side: DiffReviewSide,
  startLine: number,
  endLine: number,
  opts?: { maxLines?: number; maxChars?: number },
): string {
  if (!hunks.length) return "";
  if (!Number.isFinite(startLine) || !Number.isFinite(endLine)) return "";
  const lo = Math.max(1, Math.floor(Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.floor(Math.max(startLine, endLine)));
  const maxLines = Math.max(1, opts?.maxLines ?? 24);
  const maxChars = Math.max(32, opts?.maxChars ?? 1600);

  const collected: string[] = [];

  for (const hunk of hunks) {
    if (!hunk) continue;
    const lines = hunk.split(/\r?\n/);
    let inHunk = false;
    let oldLine = 0;
    let newLine = 0;
    let oldRem = 0;
    let newRem = 0;

    for (const line of lines) {
      const headerMatch = HUNK_HEADER_RE.exec(line);
      if (headerMatch) {
        inHunk = true;
        oldLine = Number.parseInt(headerMatch[1]!, 10);
        oldRem = headerMatch[2] !== undefined ? Number.parseInt(headerMatch[2], 10) : 1;
        newLine = Number.parseInt(headerMatch[3]!, 10);
        newRem = headerMatch[4] !== undefined ? Number.parseInt(headerMatch[4], 10) : 1;
        continue;
      }

      if (!inHunk) continue;

      if (line.startsWith("\\")) {
        // `\ No newline at end of file` does not advance line counters
        continue;
      }

      if (oldRem <= 0 && newRem <= 0) {
        inHunk = false;
        continue;
      }

      if (line.startsWith("+")) {
        if (side === "new" && newLine >= lo && newLine <= hi) {
          collected.push(line);
        }
        newLine += 1;
        newRem -= 1;
      } else if (line.startsWith("-")) {
        if (side === "old" && oldLine >= lo && oldLine <= hi) {
          collected.push(line);
        }
        oldLine += 1;
        oldRem -= 1;
      } else {
        const displayLine = line.startsWith(" ") ? line : ` ${line}`;
        if (
          (side === "old" && oldLine >= lo && oldLine <= hi) ||
          (side === "new" && newLine >= lo && newLine <= hi)
        ) {
          collected.push(displayLine);
        }
        oldLine += 1;
        newLine += 1;
        oldRem -= 1;
        newRem -= 1;
      }
    }
  }

  if (collected.length === 0) return "";

  let outputLines = collected;
  let truncatedByLines = false;
  if (collected.length > maxLines) {
    outputLines = collected.slice(0, maxLines);
    truncatedByLines = true;
  }

  let joined = outputLines.join("\n");
  if (truncatedByLines) {
    joined += `\n… (+${collected.length - maxLines} lines truncated)`;
  }

  if (joined.length > maxChars) {
    const suffix = "\n… (truncated)";
    const budget = Math.max(1, maxChars - suffix.length);
    let cut = joined.slice(0, budget);
    const lastNl = cut.lastIndexOf("\n");
    if (lastNl >= Math.floor(budget * 0.5)) {
      cut = cut.slice(0, lastNl);
    }
    joined = `${cut}${suffix}`;
  }

  return joined;
}

/**
 * Builds `extendData` for `@git-diff-view/react` for a single file.
 *
 * CRITICAL `@git-diff-view/react@0.1.8` invariant:
 * NEVER return `undefined` when empty — always return `{ oldFile: {}, newFile: {} }`
 * so deleting the last comment clears the library's internal reactivity store cleanly.
 */
export function buildExtendDataForFile(
  comments: readonly DiffReviewComment[],
  filePath: string,
): DiffExtendDataForFile {
  const oldBuckets = new Map<string, DiffReviewComment[]>();
  const newBuckets = new Map<string, DiffReviewComment[]>();

  for (const comment of comments) {
    if (comment.filePath !== filePath) continue;
    const anchorLine = String(Math.max(1, Math.max(comment.startLine, comment.endLine)));
    const targetMap = comment.side === "old" ? oldBuckets : newBuckets;
    const list = targetMap.get(anchorLine);
    if (list) {
      list.push(comment);
    } else {
      targetMap.set(anchorLine, [comment]);
    }
  }

  const compareByCreated = (a: DiffReviewComment, b: DiffReviewComment) =>
    a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

  const oldFile: Record<string, { data: DiffReviewComment[] }> = {};
  for (const [lineKey, list] of oldBuckets.entries()) {
    list.sort(compareByCreated);
    oldFile[lineKey] = { data: list };
  }

  const newFile: Record<string, { data: DiffReviewComment[] }> = {};
  for (const [lineKey, list] of newBuckets.entries()) {
    list.sort(compareByCreated);
    newFile[lineKey] = { data: list };
  }

  return { oldFile, newFile };
}

export function formatDiffLineRange(
  startLine: number,
  endLine: number,
  side: DiffReviewSide,
): string {
  const lo = Math.max(1, Math.floor(Math.min(startLine, endLine)));
  const hi = Math.max(lo, Math.floor(Math.max(startLine, endLine)));
  const base = lo === hi ? `L${lo}` : `L${lo}–L${hi}`;
  return side === "old" ? `${base} (old)` : base;
}

function chooseSafeBacktickFence(content: string): string {
  let longestRun = 0;
  const matches = content.match(/`+/g);
  if (matches) {
    for (const m of matches) {
      if (m.length > longestRun) longestRun = m.length;
    }
  }
  return "`".repeat(Math.max(3, longestRun + 1));
}

export interface FormatDiffReviewPromptInput {
  comments: readonly DiffReviewComment[];
  diffContextLabel?: string | null;
  branchName?: string | null;
  mergeBaseOid?: string | null;
}

/**
 * Formats pending inline diff review comments into deterministic, Agent-ready Markdown
 * grouped by `filePath` and ordered by `(startLine, endLine, side, createdAt)`.
 */
export function formatDiffReviewPrompt({
  comments,
  diffContextLabel,
  branchName,
  mergeBaseOid,
}: FormatDiffReviewPromptInput): string {
  if (comments.length === 0) return "";

  const grouped = new Map<string, DiffReviewComment[]>();
  for (const comment of comments) {
    const list = grouped.get(comment.filePath);
    if (list) list.push(comment);
    else grouped.set(comment.filePath, [comment]);
  }

  const sortedFilePaths = [...grouped.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  const lines: string[] = [];
  lines.push(`请根据以下 ${comments.length} 条代码 Review 批注逐条检查并修改代码：`);

  const metaParts: string[] = [];
  if (diffContextLabel?.trim()) metaParts.push(`对比范围：${diffContextLabel.trim()}`);
  if (branchName?.trim()) metaParts.push(`分支：\`${branchName.trim()}\``);
  if (mergeBaseOid?.trim()) metaParts.push(`基准：\`${mergeBaseOid.trim().slice(0, 7)}\``);
  if (metaParts.length > 0) {
    lines.push("", `> ${metaParts.join(" · ")}`);
  }

  for (const filePath of sortedFilePaths) {
    const fileComments = grouped.get(filePath)!;
    fileComments.sort(
      (a, b) =>
        Math.min(a.startLine, a.endLine) - Math.min(b.startLine, b.endLine) ||
        Math.max(a.startLine, a.endLine) - Math.max(b.startLine, b.endLine) ||
        (a.side === b.side ? 0 : a.side === "old" ? -1 : 1) ||
        a.createdAt - b.createdAt ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );

    lines.push("", `### \`${filePath}\``);

    for (const comment of fileComments) {
      const rangeLabel = formatDiffLineRange(comment.startLine, comment.endLine, comment.side);
      lines.push("", `#### ${rangeLabel}`);

      const snippet = comment.codeSnippet.trimEnd();
      if (snippet.trim().length > 0) {
        const fence = chooseSafeBacktickFence(snippet);
        lines.push(`${fence}diff`, snippet, fence);
      }

      lines.push("", comment.body.trim());
    }
  }

  return lines.join("\n").trim();
}
