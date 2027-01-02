import type { WorkstreamSummary } from "../../lib/api.js";

export interface WorkstreamAnchorChip {
  kind: "ticket" | "version";
  label: string;
  copyValue: string;
}

export interface WorkstreamLinkAnchor {
  label: string;
  url: string;
  host: string;
}

export interface ExtractedWorkstreamAnchors {
  tickets: WorkstreamAnchorChip[];
  versions: WorkstreamAnchorChip[];
  links: WorkstreamLinkAnchor[];
  stayDays: number;
  createdDays: number;
  isStale: boolean;
  hasAnyAnchor: boolean;
}

export type AnchorExtractorInput = Pick<
  WorkstreamSummary,
  "title" | "briefMd" | "tags" | "createdAt" | "updatedAt"
> & {
  closureSummary?: string | null;
};

const MAX_TICKET_CHIPS = 6;
const MAX_VERSION_CHIPS = 4;
const MAX_LINK_CHIPS = 4;
const MAX_CHIP_LABEL_LEN = 32;
const MAX_LINK_LABEL_LEN = 36;
const STALE_THRESHOLD_DAYS = 7;
const MS_PER_DAY = 86_400_000;

/**
 * Common uppercase prefix-number tokens that are technical standards rather than issue keys.
 */
const NON_TICKET_PREFIXES = new Set([
  "UTF",
  "HTTP",
  "HTTPS",
  "SHA",
  "MD",
  "ISO",
  "RFC",
  "ECMA",
  "IEEE",
  "CSS",
  "HTML",
  "TLS",
  "SSL",
  "AES",
  "RSA",
  "HMAC",
  "UUID",
  "BASE",
  "ARM",
  "X86",
  "WIN",
  "MAC",
  "IOS",
  "ES",
  "NODE",
  "V1",
  "V2",
  "V3",
  "L0",
  "L1",
  "L2",
]);

function truncateLabel(raw: string, maxLen: number): string {
  const clean = raw.replace(/\s+/g, " ").trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

/**
 * Validates and normalizes an external URL, strictly allowing only `http:` and `https:`
 * schemes (rejecting `javascript:`, `data:`, `vbscript:`, `file:`, control characters, etc.).
 */
export function isSafeExternalUrl(rawUrl: string): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  // Reject control characters or whitespace embedded in scheme/URL
  if (/[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

function stripInlineMarkdown(label: string): string {
  return label
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
    .replace(/[`*_~]/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function fallbackHostLabel(url: string): string {
  try {
    const parsed = new URL(url);
    const host = parsed.hostname.replace(/^www\./i, "");
    const pathPart = parsed.pathname && parsed.pathname !== "/" ? parsed.pathname : "";
    return truncateLabel(`${host}${pathPart}`, MAX_LINK_LABEL_LEN);
  } catch {
    return truncateLabel(url, MAX_LINK_LABEL_LEN);
  }
}

/**
 * Computes non-negative whole days elapsed since `timestampMs`.
 */
export function computeElapsedDays(timestampMs: number | null | undefined, nowMs: number): number {
  if (typeof timestampMs !== "number" || !Number.isFinite(timestampMs) || timestampMs <= 0) {
    return 0;
  }
  const diff = nowMs - timestampMs;
  if (diff <= 0) return 0;
  return Math.floor(diff / MS_PER_DAY);
}

/**
 * Deterministically extracts lightweight operational display anchors from an existing
 * `WorkstreamSummary` (`title`, `briefMd`, `tags`, `createdAt`, `updatedAt`) with zero
 * backend protocol changes:
 * - Ticket/Issue references (`PR #42`, `#12345`, `PROJ-123`)
 * - Version chips (`vX.Y.Z` / semver patterns)
 * - Up to 4 safe clickable Markdown links (`[label](https://...)`, `http:`/`https:` only)
 * - Age / days since last update (`stayDays`) & creation (`createdDays`)
 */
export function extractWorkstreamAnchors(
  ws: AnchorExtractorInput,
  nowMs: number = Date.now(),
): ExtractedWorkstreamAnchors {
  const title = ws.title ?? "";
  const briefMd = ws.briefMd ?? "";
  const closureSummary = ws.closureSummary ?? "";
  const tags = Array.isArray(ws.tags) ? ws.tags : [];

  const textPool = [title, tags.join(" "), briefMd].filter(Boolean).join("\n");
  const linkPool = [briefMd, closureSummary].filter(Boolean).join("\n");

  // 1. Extract safe Markdown links first so we can avoid double-matching URL fragments as tickets
  const links: WorkstreamLinkAnchor[] = [];
  const seenUrls = new Set<string>();
  const markdownLinkRe = /(?<!!)\[([^\]]{0,200})\]\(\s*([^)\s]+)(?:\s+(?:"[^"]*"|'[^']*'))?\s*\)/g;
  let linkMatch: RegExpExecArray | null;
  while ((linkMatch = markdownLinkRe.exec(linkPool)) !== null) {
    if (links.length >= MAX_LINK_CHIPS) break;
    const rawLabel = linkMatch[1] ?? "";
    const rawUrl = linkMatch[2] ?? "";
    const safeUrl = isSafeExternalUrl(rawUrl);
    if (!safeUrl) continue;
    const normUrl = safeUrl.replace(/\/$/, "");
    if (seenUrls.has(normUrl)) continue;
    seenUrls.add(normUrl);

    let host = "";
    try {
      host = new URL(safeUrl).hostname.replace(/^www\./i, "");
    } catch {
      host = "";
    }
    const cleanLabel = stripInlineMarkdown(rawLabel);
    const label = cleanLabel
      ? truncateLabel(cleanLabel, MAX_LINK_LABEL_LEN)
      : fallbackHostLabel(safeUrl);
    links.push({ label, url: safeUrl, host });
  }

  // Strip raw URLs before matching ticket/version tokens so URL paths/hashes don't pollute chips
  const textWithoutUrls = textPool.replace(/https?:\/\/[^\s)>"'`]+/gi, " ");

  // 2. Extract Ticket / Issue / PR references
  const tickets: WorkstreamAnchorChip[] = [];
  const seenTickets = new Set<string>();
  const seenPlainIssueNums = new Set<string>();

  const pushTicket = (label: string) => {
    if (tickets.length >= MAX_TICKET_CHIPS) return;
    const clipped = truncateLabel(label, MAX_CHIP_LABEL_LEN);
    const key = clipped.toLowerCase();
    if (seenTickets.has(key)) return;
    seenTickets.add(key);
    tickets.push({ kind: "ticket", label: clipped, copyValue: clipped });
  };

  // 2a. Explicit PR references (`PR #42`, `PR#42`)
  const prRefRe = /\bPR\s*#(\d{1,7})\b/gi;
  let match: RegExpExecArray | null;
  while ((match = prRefRe.exec(textWithoutUrls)) !== null) {
    const num = match[1]!;
    seenPlainIssueNums.add(num);
    pushTicket(`PR #${num}`);
  }

  // 2b. Jira/Linear/Tracker keys (`PROJ-123`, `NOUS-42`, `ENG-1024`)
  const jiraRefRe = /(?:^|[\s(\[{,:;/])([A-Z][A-Z0-9]{1,9}-\d{1,7})(?=$|[\s)\]},.:;/!?])/g;
  while ((match = jiraRefRe.exec(textWithoutUrls)) !== null) {
    const token = match[1]!;
    const prefix = token.split("-")[0]!;
    if (NON_TICKET_PREFIXES.has(prefix)) continue;
    pushTicket(token);
  }

  // 2c. Standalone `#12345` issue refs (avoids hex colors `#123abc` and headings `# Title`)
  const issueRefRe = /(?:^|[\s(\[{,:;/])#(\d{1,7})(?=$|[\s)\]},.:;/!?])/g;
  while ((match = issueRefRe.exec(textWithoutUrls)) !== null) {
    const num = match[1]!;
    if (seenPlainIssueNums.has(num)) continue;
    seenPlainIssueNums.add(num);
    pushTicket(`#${num}`);
  }

  // 3. Extract Semver / Version chips (`v0.7.2`, `v1.2.3-rc.1`, `v2.0.0-beta.3`, `v0.7.2b`)
  const versions: WorkstreamAnchorChip[] = [];
  const seenVersions = new Set<string>();
  const versionRe =
    /(?:^|[\s(\[{,:;/#])(v\d+\.\d+(?:\.\d+)?(?:[a-z]\d*)?(?:-[0-9A-Za-z.-]+)?)(?=$|[\s)\]},.:;/!?])/gi;
  while ((match = versionRe.exec(textWithoutUrls)) !== null) {
    if (versions.length >= MAX_VERSION_CHIPS) break;
    const rawVer = match[1]!;
    const normalized = `v${rawVer.slice(1)}`;
    const key = normalized.toLowerCase();
    if (seenVersions.has(key)) continue;
    seenVersions.add(key);
    const clipped = truncateLabel(normalized, MAX_CHIP_LABEL_LEN);
    versions.push({ kind: "version", label: clipped, copyValue: clipped });
  }

  const stayDays = computeElapsedDays(ws.updatedAt, nowMs);
  const createdDays = computeElapsedDays(ws.createdAt, nowMs);
  const isStale = stayDays >= STALE_THRESHOLD_DAYS;

  return {
    tickets,
    versions,
    links,
    stayDays,
    createdDays,
    isStale,
    hasAnyAnchor: tickets.length > 0 || versions.length > 0 || links.length > 0,
  };
}
