import type {
  AcpAuthStatusState,
  AcpExtensionKind,
  BrowserLaunchMode,
  BrowserSsoStatus,
  BrowserTakeoverHandoffKind,
  BrowserTakeoverOrigin,
  BrowserTakeoverStatus,
  DecisionOption,
  DecisionStatus,
  DurableEventRecord,
  FailoverErrorClass,
  ProviderFailoverMode,
  SessionSummary,
  SubagentErrorGroup,
  SubagentSummaryRecord,
  SubagentUsageMetrics,
  UploadedArtifactRef,
} from "./api.js";
import { formatDurationHuman } from "./rollover-chains.js";
export {
  extractQuickReplyOptions,
  foldRolloverChains,
  formatDurationHuman,
  formatRelativeTime,
  getSessionStatusMeta,
  sanitizeSessionTitle,
  SESSION_STATUS_META,
  stripMarkdownSummary,
  type ExtractedQuickReplyOptions,
  type FoldedSessionChain,
  type RolloverChainableSession,
  type SessionStatusMeta,
  type SessionStatusValue,
} from "./rollover-chains.js";

/**
 * Stabilizes incomplete Markdown during live token streaming by closing an unbalanced
 * triple-backtick code fence so code blocks render smoothly without raw-backtick flicker.
 */
export function stabilizeStreamingMarkdown(md: string): string {
  if (!md) return "";
  const fenceMatches = md.match(/```/g);
  if (fenceMatches && fenceMatches.length % 2 === 1) {
    return `${md}\n\`\`\``;
  }
  return md;
}

export { createRafDeltaBatcher } from "./raf-delta-batcher.js";

/**
 * Computes prompt-cache hit percentage safely (`0..100`), handling providers that report
 * `cachedTokens` separately from uncached `inputTokens` (`cachedTokens > inputTokens`).
 * Fixes absurd >100% values like `缓存 470%` (P0-11).
 */
export function computeCacheHitPercent(inputTokens: number, cachedTokens: number): number {
  if (!Number.isFinite(cachedTokens) || cachedTokens <= 0) return 0;
  const safeInput = Number.isFinite(inputTokens) && inputTokens > 0 ? inputTokens : 0;
  const denominator = cachedTokens > safeInput ? safeInput + cachedTokens : safeInput;
  if (denominator <= 0) return 0;
  return Math.max(0, Math.min(100, Math.round((cachedTokens / denominator) * 100)));
}

export interface ParsedQuotedChannelMessage {
  header?: string;
  title?: string;
  subtitle?: string;
  body: string;
}

export interface ParsedChannelMessage {
  isWrapped: boolean;
  channelLabel?: string;
  senderInfo?: string;
  body: string;
  quotedMessage?: ParsedQuotedChannelMessage;
  bridgeContext?: string;
}

function stripRawCardTags(text: string): { title?: string; subtitle?: string; cleanBody: string } {
  let title: string | undefined;
  let subtitle: string | undefined;
  const openTagRe = /<card\b([^>]*)>/gi;
  const cleaned = text
    .replace(openTagRe, (_full, attrs: string) => {
      if (!title) {
        const tMatch = /\btitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const val = (tMatch?.[1] ?? tMatch?.[2] ?? "").trim();
        if (val) title = val;
      }
      if (!subtitle) {
        const sMatch = /\bsubtitle\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(attrs);
        const val = (sMatch?.[1] ?? sMatch?.[2] ?? "").trim();
        if (val) subtitle = val;
      }
      return "";
    })
    .replace(/<\/card>/gi, "")
    .replace(/^\s*(?:---+|\*\*\*+|───+)\s*$/gm, "")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return {
    ...(title ? { title } : {}),
    ...(subtitle ? { subtitle } : {}),
    cleanBody: cleaned,
  };
}

function extractLeadingQuotedBlock(working: string): {
  quotedMessage?: ParsedQuotedChannelMessage;
  remainingBody: string;
} {
  const normalized = working.replace(/\r\n/g, "\n").trim();

  // Case 1: Chinese channel-bridge quoted header `【...引用...】`
  const quoteHeaderMatch = /^【([^】]*引用[^】]*)】\s*\n?/.exec(normalized);
  if (quoteHeaderMatch) {
    const header = quoteHeaderMatch[1]!.trim();
    const afterHeader = normalized.slice(quoteHeaderMatch[0].length).trim();

    // 1a. Embedded `<card ...>...</card>` inside quoted preamble
    const lastCloseCardIdx = afterHeader.toLowerCase().lastIndexOf("</card>");
    if (lastCloseCardIdx >= 0) {
      const rawQuoted = afterHeader.slice(0, lastCloseCardIdx + "</card>".length);
      let trailing = afterHeader
        .slice(lastCloseCardIdx + "</card>".length)
        .replace(/^\s*(?:---+|\*\*\*+|───+|===+)\s*(?:\n|$)/, "")
        .replace(/^\s*(?:【(?:用户回复|当前消息|用户消息|回复内容|新消息)】|(?:用户回复|当前消息|回复内容|回复)[:：])\s*/, "")
        .trim();
      if (trailing) {
        const card = stripRawCardTags(rawQuoted);
        return {
          quotedMessage: {
            header,
            ...(card.title ? { title: card.title } : {}),
            ...(card.subtitle ? { subtitle: card.subtitle } : {}),
            body: card.cleanBody,
          },
          remainingBody: trailing,
        };
      }
    }

    // 1b. Explicit separator `---` / `───` or `【用户回复】` / `【当前消息】`
    const explicitReplyMarker =
      /\n\s*(?:【(?:用户回复|当前消息|用户消息|回复内容|新消息)】|(?:用户回复|当前消息|回复内容)[:：])\s*/.exec(
        afterHeader,
      );
    if (explicitReplyMarker && explicitReplyMarker.index > 0) {
      const rawQuoted = afterHeader.slice(0, explicitReplyMarker.index).trim();
      const trailing = afterHeader
        .slice(explicitReplyMarker.index + explicitReplyMarker[0].length)
        .trim();
      if (trailing) {
        const card = stripRawCardTags(rawQuoted);
        return {
          quotedMessage: {
            header,
            ...(card.title ? { title: card.title } : {}),
            ...(card.subtitle ? { subtitle: card.subtitle } : {}),
            body: card.cleanBody,
          },
          remainingBody: trailing,
        };
      }
    }

    const sepMatches = [...afterHeader.matchAll(/\n[ \t]*(?:---+|\*\*\*+|───+|===+)[ \t]*\n/g)];
    if (sepMatches.length > 0) {
      const lastSep = sepMatches[sepMatches.length - 1]!;
      const rawQuoted = afterHeader.slice(0, lastSep.index!).trim();
      const trailing = afterHeader.slice(lastSep.index! + lastSep[0].length).trim();
      if (rawQuoted && trailing) {
        const card = stripRawCardTags(rawQuoted);
        return {
          quotedMessage: {
            header,
            ...(card.title ? { title: card.title } : {}),
            ...(card.subtitle ? { subtitle: card.subtitle } : {}),
            body: card.cleanBody,
          },
          remainingBody: trailing,
        };
      }
    }

    // 1c. Blank-line separation between quoted block and trailing actual user reply
    const doubleBreakIdx = afterHeader.lastIndexOf("\n\n");
    if (doubleBreakIdx > 0) {
      const rawQuoted = afterHeader.slice(0, doubleBreakIdx).trim();
      const trailing = afterHeader.slice(doubleBreakIdx + 2).trim();
      if (rawQuoted && trailing) {
        const card = stripRawCardTags(rawQuoted);
        return {
          quotedMessage: {
            header,
            ...(card.title ? { title: card.title } : {}),
            ...(card.subtitle ? { subtitle: card.subtitle } : {}),
            body: card.cleanBody,
          },
          remainingBody: trailing,
        };
      }
    }
  }

  // Case 2: Leading `<card ...>...</card>` block directly before the user's reply
  if (/^<card\b/i.test(normalized)) {
    const closeIdx = normalized.toLowerCase().lastIndexOf("</card>");
    if (closeIdx > 0) {
      const rawQuoted = normalized.slice(0, closeIdx + "</card>".length);
      const trailing = normalized
        .slice(closeIdx + "</card>".length)
        .replace(/^\s*(?:---+|\*\*\*+|───+|===+)\s*(?:\n|$)/, "")
        .trim();
      if (trailing) {
        const card = stripRawCardTags(rawQuoted);
        return {
          quotedMessage: {
            header: "引用上一条消息",
            ...(card.title ? { title: card.title } : {}),
            ...(card.subtitle ? { subtitle: card.subtitle } : {}),
            body: card.cleanBody,
          },
          remainingBody: trailing,
        };
      }
    }
  }

  // Case 3: ChannelGateway `> Quoted (sender): ...` prefix followed by user message
  const gatewayQuoteMatch = /^>\s*Quoted\s*\(([^)]*)\):\s*(.+)\n+([\s\S]+)$/i.exec(normalized);
  if (gatewayQuoteMatch) {
    const sender = gatewayQuoteMatch[1]!.trim();
    const quotedText = gatewayQuoteMatch[2]!.trim();
    const trailing = gatewayQuoteMatch[3]!.trim();
    if (trailing) {
      const card = stripRawCardTags(quotedText);
      return {
        quotedMessage: {
          header: sender ? `引用 ${sender} 的消息` : "引用上一条消息",
          ...(card.title ? { title: card.title } : {}),
          ...(card.subtitle ? { subtitle: card.subtitle } : {}),
          body: card.cleanBody,
        },
        remainingBody: trailing,
      };
    }
  }

  return { remainingBody: working };
}

/**
 * Parses historical or bridged channel user messages such as:
 * `【来自主人飞书私聊 ...】\n[turn:abc123]\n【引用的上一条消息】...\n<human text>\n（执行说明：...）`
 * into a clean human body, optional collapsible quoted block, source badge label, and collapsible bridge context.
 */
export function parseChannelMessage(rawText: string): ParsedChannelMessage {
  const trimmed = rawText.trim();
  if (!trimmed) return { isWrapped: false, body: "" };

  const contextParts: string[] = [];
  let working = trimmed;
  let channelLabel: string | undefined;
  let senderInfo: string | undefined;
  let isWrapped = false;

  // Strip repeated leading machine prefixes: `[TIER:*]`, `[turn:*]`, `[NON-OWNER READ-ONLY L0 CONTEXT ...]`
  for (let i = 0; i < 6; i++) {
    const tierMatch = /^\[TIER:[^\]]+\]\s*/i.exec(working);
    if (tierMatch) {
      contextParts.push(tierMatch[0].trim());
      working = working.slice(tierMatch[0].length).trimStart();
      isWrapped = true;
      continue;
    }
    const turnMatch = /^\[turn:[^\]]+\]\s*/i.exec(working);
    if (turnMatch) {
      contextParts.push(turnMatch[0].trim());
      working = working.slice(turnMatch[0].length).trimStart();
      isWrapped = true;
      continue;
    }
    const nonOwnerMatch = /^\[NON-OWNER READ-ONLY L0 CONTEXT from ([^\]]+)\]\s*/i.exec(working);
    if (nonOwnerMatch) {
      contextParts.push(nonOwnerMatch[0].trim());
      working = working.slice(nonOwnerMatch[0].length).trimStart();
      channelLabel = channelLabel ?? `访客只读 · ${nonOwnerMatch[1]!.trim()}`;
      senderInfo = senderInfo ?? nonOwnerMatch[1]!.trim();
      isWrapped = true;
      continue;
    }
    // Match leading Chinese channel bridge header `【来自...】`
    const headerMatch = /^【(来自[^】]{1,120})】\s*\r?\n?/.exec(working);
    if (headerMatch) {
      isWrapped = true;
      const headerContent = headerMatch[1]!.trim();
      contextParts.push(`【${headerContent}】`);
      working = working.slice(headerMatch[0].length).trimStart();

      if (/飞书/.test(headerContent)) {
        channelLabel = /群/.test(headerContent) ? "飞书群聊" : "飞书私聊";
      } else if (/telegram/i.test(headerContent)) {
        channelLabel = "Telegram";
      } else if (/webhook/i.test(headerContent)) {
        channelLabel = "Webhook";
      } else {
        channelLabel = headerContent.replace(/^来自/, "").slice(0, 18).trim() || "外部通道";
      }
      senderInfo = headerContent;
      continue;
    }
    break;
  }

  // Extract trailing bridge execution instruction block `（执行说明：...）` or `(执行说明：...)`
  const execInstrRe =
    /(?:\r?\n\s*|\s+)(?:[（(](?:执行说明|系统说明|桥接说明|回复规范)[:：][\s\S]*?[）)]|【(?:执行说明|系统说明|桥接说明)】[\s\S]*)$/;
  const instrMatch = execInstrRe.exec(working);
  if (instrMatch) {
    isWrapped = true;
    contextParts.push(instrMatch[0].trim());
    working = working.slice(0, instrMatch.index).trimEnd();
  }

  // Strip optional "消息内容：" / "用户消息：" prefix immediately following bridge header
  if (isWrapped) {
    working = working.replace(/^(?:消息内容|用户消息|正文)[:：]\s*/, "").trim();
    // Strip any stray `[turn:...]` / `[TIER:...]` right after header/label
    const nestedPrefix = /^\[(?:turn|TIER):[^\]]+\]\s*/i.exec(working);
    if (nestedPrefix) {
      contextParts.push(nestedPrefix[0].trim());
      working = working.slice(nestedPrefix[0].length).trimStart();
    }
  }

  // Extract leading quoted-reply block so the actual user instruction surfaces prominently FIRST
  const { quotedMessage, remainingBody } = extractLeadingQuotedBlock(working);
  if (quotedMessage) {
    working = remainingBody;
    // Strip any stray `[turn:...]` immediately preceding the actual reply after quote block
    const postQuotePrefix = /^\[(?:turn|TIER):[^\]]+\]\s*/i.exec(working);
    if (postQuotePrefix) {
      contextParts.push(postQuotePrefix[0].trim());
      working = working.slice(postQuotePrefix[0].length).trimStart();
    }
  }

  if (!isWrapped && !quotedMessage) {
    return { isWrapped: false, body: rawText };
  }

  return {
    isWrapped,
    ...(isWrapped ? { channelLabel: channelLabel ?? "通道桥接" } : {}),
    ...(senderInfo ? { senderInfo } : {}),
    body: working || trimmed,
    ...(quotedMessage ? { quotedMessage } : {}),
    ...(contextParts.length > 0 ? { bridgeContext: contextParts.join("\n\n") } : {}),
  };
}

export interface ChildReportEntry {
  botName: string;
  childSessionId?: string;
  status?: string;
  body: string;
}

export interface ParsedChildReport {
  isChildReport: boolean;
  reports: ChildReportEntry[];
}

/**
 * Detects and parses `[CHILD_REPORT from <botName> (session=..., status=...)]\n<body>`
 * blocks (single or multiple queued reports) so UI renders them as collaboration report cards (P0-11).
 */
export function parseChildReport(rawText: string): ParsedChildReport {
  const trimmed = rawText.trim();
  if (!/^\[CHILD_REPORT\s+from\s+/i.test(trimmed)) {
    return { isChildReport: false, reports: [] };
  }

  const blocks = trimmed
    .split(/(?=^\[CHILD_REPORT\s+from\s+)/im)
    .map((b) => b.trim())
    .filter(Boolean);

  const reports: ChildReportEntry[] = [];
  for (const block of blocks) {
    const m = /^\[CHILD_REPORT\s+from\s+([^\(\]]+?)(?:\s*\(([^)]*)\))?\]\s*\r?\n?([\s\S]*)$/i.exec(
      block,
    );
    if (!m) continue;
    const botName = (m[1] ?? "子 Bot").trim();
    const meta = m[2] ?? "";
    const body = (m[3] ?? "").trim();
    const sessionMatch = /session\s*=\s*([^\s,)]+)/i.exec(meta);
    const statusMatch = /status\s*=\s*([^\s,)]+)/i.exec(meta);
    reports.push({
      botName,
      ...(sessionMatch?.[1] ? { childSessionId: sessionMatch[1] } : {}),
      ...(statusMatch?.[1] ? { status: statusMatch[1] } : {}),
      body,
    });
  }

  return {
    isChildReport: reports.length > 0,
    reports,
  };
}

export interface OutboundDraftItem {
  raw: string;
  channel?: string;
  target?: string;
  title?: string;
  content?: string;
  data: Record<string, unknown>;
}

export interface ExtractedOutboundDrafts {
  cleanMarkdown: string;
  drafts: OutboundDraftItem[];
}

const OUTBOUND_DRAFT_RE = /<!--\s*OUTBOUND_DRAFT\b([\s\S]*?)-->/g;
const OUTBOUND_DRAFT_CODE_FENCE_OR_INLINE_RE = /(```[\s\S]*?```|~~~[\s\S]*?~~~|`[^`\n]+`)/g;
const PLACEHOLDER_DRAFT_RE =
  /^(?:\.{2,}|…+|\{\s*(?:\.{2,}|…+)?\s*\}|\[\s*(?:\.{2,}|…+)?\s*\]|<\s*(?:\.{2,}|…+)?\s*>|tbd|todo|placeholder|none|null|n\/a|-+)$/i;

function isPlaceholderDraftValue(val?: string): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (!trimmed) return true;
  return PLACEHOLDER_DRAFT_RE.test(trimmed);
}

/**
 * Extracts `<!-- OUTBOUND_DRAFT {...} -->` markers from assistant Markdown so they can be
 * rendered as clean, compact draft preview cards instead of raw HTML comments / JSON (P0-11).
 * Ignores code spans/fenced code examples and bare placeholder payloads (e.g. `...` or `{}`).
 */
export function extractOutboundDrafts(rawText: string): ExtractedOutboundDrafts {
  if (!rawText || !rawText.includes("OUTBOUND_DRAFT")) {
    return { cleanMarkdown: rawText, drafts: [] };
  }

  const drafts: OutboundDraftItem[] = [];
  const processTextSegment = (segment: string): string =>
    segment.replace(OUTBOUND_DRAFT_RE, (full, innerRaw: string) => {
      const inner = innerRaw.trim();
      if (!inner || isPlaceholderDraftValue(inner)) {
        return full;
      }

      let data: Record<string, unknown> | null = null;
      try {
        const parsed = JSON.parse(inner) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          data = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON placeholder or prose explanation like `<!-- OUTBOUND_DRAFT ... -->`: ignore safely
        return full;
      }

      if (!data) return full;

      const pickStr = (...keys: string[]): string | undefined => {
        for (const k of keys) {
          const v = data![k];
          if (typeof v === "string" && !isPlaceholderDraftValue(v)) return v.trim();
        }
        return undefined;
      };

      const channel = pickStr("channel", "platform", "via");
      const target = pickStr(
        "target",
        "to",
        "recipient",
        "chatName",
        "chat_name",
        "chatId",
        "chat_id",
        "receive_id",
      );
      const title = pickStr("title", "subject", "summary");
      const content = pickStr("content", "text", "message", "body", "markdown", "raw");

      // Require at least a real non-placeholder content/title, or a real target paired with meaningful data
      const hasValidBody = Boolean(content || title);
      if (!hasValidBody) {
        return full;
      }

      drafts.push({
        raw: inner,
        channel,
        target,
        title,
        content,
        data,
      });
      return "";
    });

  // Preserve fenced code blocks and inline code spans verbatim so docs mentioning draft syntax never emit cards
  const parts = rawText.split(OUTBOUND_DRAFT_CODE_FENCE_OR_INLINE_RE);
  const cleanMarkdown = parts
    .map((part, idx) => (idx % 2 === 1 ? part : processTextSegment(part)))
    .join("")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { cleanMarkdown, drafts };
}

const CLI_SWARM_OPEN_BOARD_HINT_LINE_RE =
  /^[ \t]*Run\s+\/swarm\s+board\b[^\n]*open the live board\.?[ \t]*$/i;

/**
 * Strips standalone AGY CLI TUI swarm board instructions (e.g.
 * `Run /swarm board (default shortcut alt+s) to open the live board.`) outside fenced
 * code blocks so Web/Desktop clients never display broken terminal-only shortcuts on
 * either newly streamed turns or persisted historical sessions.
 * Preserves identical text inside fenced code blocks (including unclosed streaming fences)
 * and inline code spans verbatim.
 */
export function stripCliSwarmBoardHints(rawText: string): string {
  if (!rawText || !/\/swarm\s+board\b/i.test(rawText)) {
    return rawText;
  }

  const lines = rawText.split(/\r?\n/);
  const kept: string[] = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;
  let removedAny = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (!inFence) {
      const openMatch = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (openMatch) {
        const marker = openMatch[1]!;
        const rest = openMatch[2] ?? "";
        // Per CommonMark, backtick fence info strings cannot contain backticks
        if (marker[0] !== "`" || !rest.includes("`")) {
          inFence = true;
          fenceChar = marker[0]!;
          fenceLen = marker.length;
        }
        kept.push(line);
        continue;
      }

      if (CLI_SWARM_OPEN_BOARD_HINT_LINE_RE.test(line)) {
        removedAny = true;
        while (
          kept.length > 0 &&
          kept[kept.length - 1]!.trim() === "" &&
          i + 1 < lines.length &&
          lines[i + 1]!.trim() === ""
        ) {
          kept.pop();
        }
        continue;
      }

      kept.push(line);
    } else {
      kept.push(line);
      const closeRe = new RegExp(`^[ ]{0,3}${fenceChar}{${fenceLen},}[ \\t]*$`);
      if (closeRe.test(line)) {
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }

  if (!removedAny) {
    return rawText;
  }

  while (kept.length > 0 && kept[kept.length - 1]!.trim() === "") {
    kept.pop();
  }

  return kept.join("\n");
}

export interface ToolExecutionStep {
  id: string;
  callId: string;
  name: string;
  label: string;
  detail: string;
  category:
    | "read"
    | "edit"
    | "exec"
    | "delegate"
    | "subagent"
    | "browser"
    | "computer"
    | "knowledge"
    | "other";
  input: unknown;
  output?: string;
  isError?: boolean;
  durationMs?: number;
  status: "running" | "done" | "error" | "cancelled";
  delegatedSessionId?: string;
  isSubagentTool?: boolean;
  subagentId?: string;
  subagentRole?: string;
  subagentPromptPreview?: string;
  subagentStatus?: "running" | "done" | "error" | "cancelled";
  subagentStartedAt?: number;
  subagentFinishedAt?: number;
  subagentSummaryPreview?: string;
  createdAt?: number;
}

export interface NativeSubagentLane {
  subagentId: string;
  turnIndex?: number;
  role: string;
  agentType?: string;
  model?: string;
  promptPreview?: string;
  prompt?: string;
  parentCallId?: string;
  status: "running" | "done" | "error" | "cancelled";
  startedAt: number;
  finishedAt?: number;
  completedAt?: number;
  durationMs?: number;
  stepCount?: number;
  successCount?: number;
  errorCount?: number;
  highErrorRate?: boolean;
  errorGroups?: SubagentErrorGroup[];
  currentAction?: string;
  thinkingPreview?: string;
  summaryPreview?: string;
  finalReport?: string;
  workspaceUris?: string[];
  usage?: SubagentUsageMetrics;
  errorMessage?: string;
  tools: ToolExecutionStep[];
}

export interface CheckpointSummary {
  turnIndex: number;
  refName: string;
  commitOid: string;
  prevRefName?: string;
  filesChanged?: number;
  additions?: number;
  deletions?: number;
  skippedUnchanged?: boolean;
}

export interface TurnUsageSummary {
  inputTokens: number;
  cachedTokens: number;
  outputTokens: number;
  peakContextTokens?: number;
  generationMs?: number;
  ttftMs?: number;
}

export interface TurnApprovalItem {
  approvalId: string;
  toolName: string;
  summary: string;
  commandPreview?: string;
  matchedRule?: string;
  matchedSnippet?: string;
  denyAllowSession?: boolean;
  riskTier?: "hard_l2" | "soft_l2";
  grantScopeHint?: string;
  level: string;
  resolvedDecision?: string;
  cancelled?: boolean;
  createdAt: number;
}

export interface TurnTakeoverItem {
  takeoverId: string;
  nodeId: string;
  profileId: string;
  leaseId?: string;
  tabLabel?: string;
  origin?: BrowserTakeoverOrigin;
  status: BrowserTakeoverStatus;
  reason: string;
  hintUrl?: string;
  checkUrl?: string;
  loginUrlPattern?: string;
  screenshotArtifactId?: string;
  screenshotUrl?: string;
  handoffKind?: BrowserTakeoverHandoffKind;
  launchMode?: BrowserLaunchMode | null;
  autoResumeOnClear?: boolean;
  resolvedBy?: string;
  resolvedUrl?: string;
  ssoStatus?: BrowserSsoStatus;
  resolutionNote?: string;
  createdAt: number;
  resolvedAt?: number;
}

export interface TurnDecisionItem {
  decisionId: string;
  title: string;
  contextMd?: string;
  question: string;
  options: DecisionOption[];
  multiSelect: boolean;
  allowCustomText: boolean;
  status: DecisionStatus;
  selectedOptionIds?: string[];
  selectedLabels?: string[];
  customText?: string;
  answeredBy?: string;
  reason?: string;
  createdAt: number;
  answeredAt?: number;
}

export interface TurnChildReportItem {
  eventId: string;
  botName: string;
  childSessionId?: string;
  status?: string;
  body: string;
  createdAt: number;
}

export interface TurnFailoverItem {
  eventId: string;
  fromProvider: string;
  fromModel: string;
  toProvider: string;
  toModel: string;
  toEffort?: string;
  errorClass: FailoverErrorClass;
  reason: string;
  mode: ProviderFailoverMode;
  mutatingToolCalls: number;
  attempt: number;
  maxAttempts: number;
  createdAt: number;
}

export interface TurnAcpExtensionItem {
  eventId: string;
  kind: AcpExtensionKind;
  method: string;
  provider?: string;
  status?: string;
  summary?: string;
  compactionId?: string;
  tokensBefore?: number;
  tokensAfter?: number;
  quotaRemaining?: number;
  quotaLimit?: number;
  quotaResetAt?: string | number;
  quotaExhausted?: boolean;
  authState?: AcpAuthStatusState;
  data?: unknown;
  truncated?: boolean;
  createdAt: number;
}

export interface TurnNarrationSegment {
  id: string;
  seq: number;
  text: string;
  createdAt: number;
  phaseLabel?: string;
}

export type TurnSteerStatus = "queued" | "consumed" | "recovered";

export interface TurnSteerItem {
  eventId: string;
  steerId?: string;
  runId?: string;
  mode?: string;
  text: string;
  artifacts?: UploadedArtifactRef[];
  status: TurnSteerStatus;
  consumedAt?: number;
  recoveredAt?: number;
  recoveredRunId?: string;
  createdAt: number;
}

export interface TurnPolicyRejectionItem {
  reason: string;
  toolName?: string;
  summary?: string;
  matchedPath?: string;
  timestamp?: number;
}

/**
 * Maps machine-readable hard policy rejection reason codes to concise Chinese UI labels.
 */
export function formatPolicyRejectionLabel(reason: string): string {
  switch (reason.trim().toLowerCase()) {
    case "readonly_root_write_denied":
      return "只读目录写保护拦截";
    case "l0_write_denied":
    case "l0_write_or_exec_denied":
      return "L0 只读模式写入拦截";
    default:
      return "安全策略保护拦截";
  }
}

export interface ConversationTurn {
  turnIndex: number;
  generation?: number;
  userEvent?: {
    eventId: string;
    text: string;
    permissionLevel: string;
    artifacts: UploadedArtifactRef[];
    createdAt: number;
    clientMessageId?: string;
  };
  childReports: TurnChildReportItem[];
  steers: TurnSteerItem[];
  tools: ToolExecutionStep[];
  narrationSegments?: TurnNarrationSegment[];
  subagents?: NativeSubagentLane[];
  failovers: TurnFailoverItem[];
  acpExtensions: TurnAcpExtensionItem[];
  approvals: TurnApprovalItem[];
  takeovers: TurnTakeoverItem[];
  decisions: TurnDecisionItem[];
  delegations: SessionSummary[];
  thinkingText?: string;
  thinkingDurationMs?: number;
  assistantFinal?: {
    eventId: string;
    seq: number;
    finalText: string;
    artifacts?: UploadedArtifactRef[];
    policyRejections?: TurnPolicyRejectionItem[];
    stopReason?: string;
    createdAt: number;
  };
  error?: {
    eventId: string;
    code: string;
    message: string;
    partialText?: string;
  };
  cancelled?: boolean;
  checkpoint?: CheckpointSummary;
  usage?: TurnUsageSummary;
  wakeupNotices?: TurnWakeupCancelledNotice[];
}

export interface TurnWakeupCancelledNotice {
  eventId: string;
  wakeupId: string;
  wakeupName: string;
  cancelledAt: number;
  cancelledBySessionId?: string | null;
  cancelledBySessionTitle?: string | null;
  reason?: string | null;
}

/**
 * Unwraps nested MCP `Arguments` / `arguments` JSON strings so tool descriptions and
 * detail views expose real structured fields instead of raw escaped strings (P1-08).
 */
export function unwrapToolInput(input: unknown): Record<string, unknown> {
  let base: Record<string, unknown> = {};
  if (typeof input === "string") {
    const t = input.trim();
    if (t.startsWith("{") && t.endsWith("}")) {
      try {
        const parsed = JSON.parse(t) as unknown;
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
          base = parsed as Record<string, unknown>;
        }
      } catch {
        return { raw: input };
      }
    } else {
      return t ? { raw: t } : {};
    }
  } else if (input && typeof input === "object" && !Array.isArray(input)) {
    base = { ...(input as Record<string, unknown>) };
  } else {
    return {};
  }

  for (const wrapperKey of ["Arguments", "arguments", "args", "params", "input"]) {
    const nested = base[wrapperKey];
    if (typeof nested === "string") {
      const trimmed = nested.trim();
      if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
        try {
          const parsed = JSON.parse(trimmed) as unknown;
          if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
            base = { ...base, ...(parsed as Record<string, unknown>) };
          }
        } catch {
          // ignore malformed nested JSON
        }
      }
    } else if (nested && typeof nested === "object" && !Array.isArray(nested)) {
      base = { ...base, ...(nested as Record<string, unknown>) };
    }
  }

  return base;
}

/**
 * Formats tool input/output cleanly, pretty-printing compressed single-line JSON strings (P1-08).
 */
export function formatToolPayload(value: unknown): string {
  if (value === undefined || value === null) return "";
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (
      (trimmed.startsWith("{") && trimmed.endsWith("}")) ||
      (trimmed.startsWith("[") && trimmed.endsWith("]"))
    ) {
      try {
        return JSON.stringify(JSON.parse(trimmed), null, 2);
      } catch {
        return value;
      }
    }
    return value;
  }
  try {
    const unwrapped =
      typeof value === "object" && !Array.isArray(value) ? unwrapToolInput(value) : value;
    return JSON.stringify(unwrapped, null, 2);
  } catch {
    return String(value);
  }
}

const FILE_EXT_RE = /\.[a-z0-9]{1,8}(?:[\s"'`)\]]|$)/i;
const PLAN_UPDATE_TOOL_RE =
  /^(?:run\s+)?(?:update_steps|todo_write|todowrite|update_plan|set_plan|write_todos)$/i;
const SUBAGENT_EXPLICIT_TOOL_RE =
  /^(?:run\s+)?(?:mcp__.+?__|nous[_:])?(?:invoke_subagent|spawn_subagent|launch_subagent|manage_subagents|define_subagent|swarm)$/i;
const SUBAGENT_CLAUDE_TOOL_RE = /^(?:run\s+)?(?:agent|task)$/i;
const SUBAGENT_MANAGE_TOOL_RE = /^(?:run\s+)?(?:mcp__.+?__|nous[_:])?manage_subagents$/i;
const SUBAGENT_DEFINE_TOOL_RE = /^(?:run\s+)?(?:mcp__.+?__|nous[_:])?define_subagent$/i;
const SUBAGENT_SWARM_TOOL_RE = /^(?:run\s+)?(?:mcp__.+?__|nous[_:])?swarm$/i;
const FILE_PREFIX_READ_RE = /^file(?:\s*[:：]|\s+)\S+/i;
const SHELL_SCRIPT_CMD_RE =
  /^(?:\/bin\/(?:ba|z)?sh|bash|sh|zsh|cmd(?:\.exe)?|pwsh|powershell(?:\.exe)?|python3?|node|cd|git|pnpm|npm|yarn|npx|cargo|curl|wget|docker|kubectl|make|cmake|go|pytest|vitest|jest)\s+/i;
const SHELL_OPERATOR_RE = /(?:&&|\|\||\$\(|<<)/;
const FILE_READ_RE =
  /(?:^|[\s:_/-])(read|read_file|view|view_file|cat|head|tail|grep|rg|search|find|glob|list|list_dir|ls|stat)(?:$|[\s:_/-])/i;
const FILE_EDIT_RE =
  /(?:^|[\s:_/-])(write|write_file|write_to_file|edit|replace|replace_file_content|patch|apply_patch|multi_edit|create_file|delete_file|worktree)(?:$|[\s:_/-])/i;
const SHELL_EXEC_RE =
  /(?:^|[\s:_/-])(exec|command|run_command|bash|shell|sh|zsh|pwsh|powershell|terminal|pty|run)(?:$|[\s:_/-])/i;
const DELEGATE_TOOL_RE =
  /^(?:mcp__.+?__|nous[_:])?(?:nous_bot_delegate|bot_delegate|delegate_task|delegate_to_bot|delegate)$/i;
const COMPUTER_TOOL_RE =
  /(?:^|[:/__])(?:nous_computer_[a-z0-9_]+|desktop_cua_[a-z0-9_]+)$/i;
const COMPUTER_RPC_RE =
  /^computer\.(?:capabilities|apps|windows|preflight|snapshot|screenshot|action)$/i;
const COMPUTER_MCP_RE =
  /^mcp(?:__[^_]+__|:[^:]+:)(?:.*nous_computer_.*|.*desktop_cua.*)$/i;

function pickCaseInsensitiveString(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const direct = obj[k];
    if (typeof direct === "string" && direct.trim()) return direct.trim();
  }
  const lowerMap = new Map<string, string>();
  for (const [key, val] of Object.entries(obj)) {
    if (typeof val === "string" && val.trim()) {
      const lowerKey = key.toLowerCase();
      if (!lowerMap.has(lowerKey)) lowerMap.set(lowerKey, val.trim());
    }
  }
  for (const k of keys) {
    const found = lowerMap.get(k.toLowerCase());
    if (found) return found;
  }
  return "";
}

function hasAnyCaseInsensitiveKey(obj: Record<string, unknown>, keys: readonly string[]): boolean {
  const wanted = new Set(keys.map((k) => k.toLowerCase()));
  for (const key of Object.keys(obj)) {
    if (wanted.has(key.toLowerCase())) return true;
  }
  return false;
}

export function describeToolCall(
  name: string,
  input: unknown,
  toolCategory?: string,
): { label: string; detail: string; category: ToolExecutionStep["category"] } {
  const cleanName = name.trim();
  const firstLine = cleanName.split(/\r?\n/, 1)[0]?.trim() || cleanName;
  const lower = cleanName.toLowerCase();
  const obj = unwrapToolInput(input);
  const pick = (...keys: string[]) => pickCaseInsensitiveString(obj, ...keys);

  // 0. Plan / task-checklist update tools (`update_steps`, `Run update_steps`, `todo_write`, `update_plan`)
  // must NEVER render as `执行命令` (`exec`) even on legacy events with `toolCategory: "shell"`.
  if (PLAN_UPDATE_TOOL_RE.test(cleanName)) {
    return {
      label: "更新计划",
      detail: cleanName,
      category: "other",
    };
  }

  // 0b. Native subagent orchestration tools (`invoke_subagent`, `spawn_subagent`, `launch_subagent`,
  // `manage_subagents`, `define_subagent`, `swarm`, and Claude `Agent`/`Task` with subagent fields)
  // MUST classify as `"subagent"` — NEVER `"delegate"` (cross-bot) and NEVER `"exec"` (`Run ...`).
  const isExplicitSubagentTool = SUBAGENT_EXPLICIT_TOOL_RE.test(cleanName);
  const isClaudeSubagentTool =
    SUBAGENT_CLAUDE_TOOL_RE.test(cleanName) &&
    hasAnyCaseInsensitiveKey(obj, [
      "subagent_type",
      "typeName",
      "role",
      "prompt",
      "description",
      "brief",
      "model",
    ]);
  if (isExplicitSubagentTool || isClaudeSubagentTool) {
    if (SUBAGENT_MANAGE_TOOL_RE.test(cleanName)) {
      const action = pick("action", "op");
      return {
        label: "管理子代理",
        detail: action ? `${action}` : cleanName,
        category: "subagent",
      };
    }
    if (SUBAGENT_DEFINE_TOOL_RE.test(cleanName)) {
      const defName = pick("name", "role", "description");
      return {
        label: defName ? `管理子代理 · ${defName}` : "管理子代理",
        detail: pick("description", "prompt").replace(/\s+/g, " ").slice(0, 96),
        category: "subagent",
      };
    }
    if (SUBAGENT_SWARM_TOOL_RE.test(cleanName)) {
      const action = pick("action").toLowerCase();
      const workerName = pick("name", "role");
      const brief = pick("brief", "prompt", "title");
      const isManage = action === "status" || action === "models" || action === "kill" || action === "model";
      return {
        label: isManage
          ? workerName
            ? `管理子代理 · ${workerName}`
            : "管理子代理"
          : workerName
            ? `启动子代理 · ${workerName}`
            : "启动子代理",
        detail: (brief || action).replace(/\s+/g, " ").slice(0, 96),
        category: "subagent",
      };
    }
    const role = pick("role", "name", "description", "subagent_type", "typeName");
    const prompt = pick("prompt", "brief", "task", "instruction", "description");
    return {
      label: role ? `启动子代理 · ${role}` : "启动子代理",
      detail: prompt.replace(/\s+/g, " ").slice(0, 96),
      category: "subagent",
    };
  }

  // 1. Honor authoritative backend `toolCategory` when provided so shell script body keywords
  //    (e.g. `list`/`read`/`stat` inside `python3 - <<'PY'`) never override shell classification,
  //    and ACP file-read titles (`File <path>`) render accurately as `读取与检索`.
  const normalizedCategory = typeof toolCategory === "string" ? toolCategory.trim().toLowerCase() : "";
  if (normalizedCategory === "subagent") {
    const role = pick("role", "name", "subagent_type", "typeName");
    const prompt = pick("prompt", "brief", "action", "task");
    return {
      label: role ? `启动子代理 · ${role}` : "启动子代理",
      detail: prompt.replace(/\s+/g, " ").slice(0, 96),
      category: "subagent",
    };
  }
  if (normalizedCategory === "shell") {
    const cmd = pick("command", "CommandLine", "commandLine", "cmd", "script");
    return {
      label: "执行命令",
      detail: (cmd ? cmd : firstLine).replace(/\s+/g, " ").slice(0, 96),
      category: "exec",
    };
  }
  if (normalizedCategory === "file_read") {
    const target = pick("path", "filePath", "file_path", "AbsolutePath", "file", "query", "pattern", "dir");
    return {
      label: "读取与检索",
      detail: target ? `${cleanName} · ${target}` : cleanName,
      category: "read",
    };
  }
  if (normalizedCategory === "file_edit") {
    const target = pick("path", "filePath", "file_path", "TargetFile", "targetFile", "branch");
    return {
      label: "修改工作区",
      detail: target ? `${cleanName} · ${target}` : cleanName,
      category: "edit",
    };
  }
  if (normalizedCategory === "delegate") {
    const targetBot = pick("targetBot", "target_bot", "botName", "bot_name", "botId", "bot_id", "bot", "target");
    const task = pick("task", "prompt", "instruction", "message", "goal");
    return {
      label: targetBot ? `跨机委派 · ${targetBot}` : "跨机委派子任务",
      detail: task.replace(/\s+/g, " ").slice(0, 96),
      category: "delegate",
    };
  }
  if (normalizedCategory === "browser") {
    const url = pick("url", "action", "selector");
    return { label: `浏览器 · ${cleanName}`, detail: url.slice(0, 80), category: "browser" };
  }
  if (normalizedCategory === "computer") {
    const target = pick("action", "windowId", "window_id", "appId", "app_id", "app", "ref", "target");
    return { label: `桌面操控 · ${cleanName}`, detail: target.slice(0, 80), category: "computer" };
  }

  // 2. Fallback heuristic (when `toolCategory` is omitted, `"mcp"`, or `"other"`):
  //    Prioritize explicit multi-line scripts / shell commands and file read/edit BEFORE loose
  //    `delegate` substring so filenames like `Read nous_bot_delegate.json` or multi-line python
  //    scripts containing `read`/`list`/`stat` are never misclassified.
  const isExplicitDelegateTool =
    DELEGATE_TOOL_RE.test(lower) ||
    (lower.includes("nous_bot_delegate") && !FILE_EXT_RE.test(lower) && !FILE_READ_RE.test(lower) && !FILE_EDIT_RE.test(lower));
  const isExplicitComputerTool =
    !FILE_EXT_RE.test(lower) &&
    (COMPUTER_TOOL_RE.test(cleanName) ||
      COMPUTER_RPC_RE.test(cleanName) ||
      COMPUTER_MCP_RE.test(cleanName));

  const hasNewline = /[\r\n]/.test(cleanName);
  const isShellCommandOrScript =
    hasNewline || SHELL_SCRIPT_CMD_RE.test(firstLine) || SHELL_OPERATOR_RE.test(firstLine);

  if (!isExplicitDelegateTool && !isExplicitComputerTool && isShellCommandOrScript) {
    const cmd = pick("command", "CommandLine", "commandLine", "cmd", "script");
    return {
      label: "执行命令",
      detail: (cmd ? cmd : firstLine).replace(/\s+/g, " ").slice(0, 96),
      category: "exec",
    };
  }

  if (
    !isExplicitDelegateTool &&
    !isExplicitComputerTool &&
    (FILE_PREFIX_READ_RE.test(cleanName) || FILE_READ_RE.test(cleanName))
  ) {
    const target = pick("path", "filePath", "file_path", "AbsolutePath", "file", "query", "pattern", "dir");
    return {
      label: "读取与检索",
      detail: target ? `${cleanName} · ${target}` : cleanName,
      category: "read",
    };
  }

  if (!isExplicitDelegateTool && !isExplicitComputerTool && FILE_EDIT_RE.test(cleanName)) {
    const target = pick("path", "filePath", "file_path", "TargetFile", "targetFile", "branch");
    return {
      label: "修改工作区",
      detail: target ? `${cleanName} · ${target}` : cleanName,
      category: "edit",
    };
  }

  if (!isExplicitDelegateTool && !isExplicitComputerTool && SHELL_EXEC_RE.test(cleanName)) {
    const cmd = pick("command", "CommandLine", "commandLine", "cmd", "script");
    return {
      label: "执行命令",
      detail: cmd ? cmd.replace(/\s+/g, " ").slice(0, 96) : cleanName,
      category: "exec",
    };
  }

  // 3. Real delegation tool (with unwrapped MCP Arguments support)
  if (isExplicitDelegateTool || (lower.includes("delegate") && !FILE_EXT_RE.test(lower))) {
    const targetBot = pick("targetBot", "target_bot", "botName", "bot_name", "botId", "bot_id", "bot", "target");
    const task = pick("task", "prompt", "instruction", "message", "goal");
    return {
      label: targetBot ? `跨机委派 · ${targetBot}` : "跨机委派子任务",
      detail: task.replace(/\s+/g, " ").slice(0, 96),
      category: "delegate",
    };
  }

  if (lower.includes("browser")) {
    const url = pick("url", "action", "selector");
    return { label: `浏览器 · ${cleanName}`, detail: url.slice(0, 80), category: "browser" };
  }

  if (isExplicitComputerTool) {
    const target = pick("action", "windowId", "window_id", "appId", "app_id", "app", "ref", "target");
    return { label: `桌面操控 · ${cleanName}`, detail: target.slice(0, 80), category: "computer" };
  }

  if (lower.includes("knowledge") || lower.includes("skill")) {
    const target = pick("name", "query", "reference", "path");
    return { label: "检索知识与技能", detail: target || cleanName, category: "knowledge" };
  }

  const fallbackDetail = pick("path", "filePath", "query", "url", "command", "name", "id");
  return { label: cleanName, detail: fallbackDetail.slice(0, 90), category: "other" };
}

const VALID_TAKEOVER_STATUSES = new Set<BrowserTakeoverStatus>([
  "waiting_human",
  "in_progress",
  "completed",
  "cancelled",
  "expired",
  "superseded",
]);

function normalizeTakeoverStatus(
  raw: unknown,
  fallback: BrowserTakeoverStatus,
): BrowserTakeoverStatus {
  if (typeof raw === "string" && VALID_TAKEOVER_STATUSES.has(raw as BrowserTakeoverStatus)) {
    return raw as BrowserTakeoverStatus;
  }
  return fallback;
}

function normalizeSsoStatus(raw: unknown): BrowserSsoStatus | undefined {
  if (raw === "healthy" || raw === "expired" || raw === "error") {
    return raw;
  }
  return undefined;
}

const SUBAGENT_UUID_PREFIX_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const SUBAGENT_HEX32_PREFIX_RE = /^([0-9a-f]{32}):(.+)$/i;
const SUBAGENT_NAMED_PREFIX_RE =
  /^((?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64}):(.+)$/i;
const NATIVE_SUBAGENT_SPAWN_TOOL_RE =
  /(?:^|[:/__])(?:invoke_subagent|spawn_subagent|launch_subagent|subagent|swarm)$|^(?:Agent|Task)$/i;
const SUBAGENT_OUTPUT_UUID_RE =
  /(?:conversation[_ ]?id|subagent[_ ]?id|agent[_ ]?id|worker[_ ]?id)\s*[:=]\s*["'`]?([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32}|(?:subagent|agent|swarm|worker)[-_][a-zA-Z0-9_-]{3,64})/i;
const GENUINE_BOT_DELEGATION_TOOL_RE =
  /(?:^|[:/__])(?:nous_bot_delegate(?:_batch)?|bot_delegate|delegate_task|delegate_to_bot|delegate)$/i;

export function parseSubagentCallIdPrefix(
  callId: string | undefined | null,
): { subagentId: string; innerCallId: string } | null {
  if (typeof callId !== "string" || !callId.includes(":")) return null;
  const trimmed = callId.trim();
  const m =
    SUBAGENT_UUID_PREFIX_RE.exec(trimmed) ??
    SUBAGENT_HEX32_PREFIX_RE.exec(trimmed) ??
    SUBAGENT_NAMED_PREFIX_RE.exec(trimmed);
  if (!m?.[1] || !m[2]) return null;
  return { subagentId: m[1].trim(), innerCallId: m[2].trim() };
}

function formatFallbackSubagentRole(subagentId: string): string {
  const clean = subagentId.trim();
  if (clean.length <= 16) return clean;
  return `Subagent ${clean.slice(0, 8)}`;
}

export function isHighErrorRate(
  stepCount: number,
  errorCount: number,
  maxConsecutiveErrors = 0,
): boolean {
  if (errorCount <= 0) return false;
  if (maxConsecutiveErrors >= 5) return true;
  if (stepCount > 0 && errorCount / stepCount >= 0.3) return true;
  return false;
}

export function extractNormalizedToolErrorMessage(step: ToolExecutionStep): {
  toolName: string;
  sampleMessage: string;
  normalizedKey: string;
} {
  let raw = "";
  if (typeof step.output === "string" && step.output.trim()) {
    const trimmed = step.output.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed) as Record<string, unknown>;
        const candidate =
          parsed.error ?? parsed.message ?? parsed.stderr ?? parsed.detail ?? parsed.reason;
        if (typeof candidate === "string" && candidate.trim()) {
          raw = candidate.trim();
        }
      } catch {
        raw = trimmed;
      }
    }
    if (!raw) raw = trimmed;
  }

  const firstLine =
    raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .find((l) => l.length > 0) ?? "";
  const sampleMessage = firstLine
    .replace(/^error\s*[:：]\s*/i, "")
    .replace(/\s+/g, " ")
    .slice(0, 120);

  const lower = sampleMessage.toLowerCase();
  let normalized = lower;
  if (
    /enoent|no such file or directory|file does not exist|path does not exist|cannot find (?:the )?(?:file|path)/i.test(
      lower,
    )
  ) {
    normalized = "file does not exist";
  } else if (/eacces|eperm|permission denied/i.test(lower)) {
    normalized = "permission denied";
  } else if (/timed?\s*out|etimedout/i.test(lower)) {
    normalized = "timeout";
  } else {
    normalized = lower
      .replace(/['"`][^'"`\n]{2,180}['"`]/g, "<arg>")
      .replace(/(?:\/[a-z0-9._-]+){2,}/gi, "<path>")
      .replace(/[a-z]:\\[^\s'"]+/gi, "<path>")
      .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<id>")
      .replace(/\b\d+\b/g, "<n>")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80);
  }

  const toolName = normalizeSubagentErrorToolName(step.name || step.label || "tool");
  const normalizedKey = normalized ? `${toolName}: ${normalized}` : `${toolName}: error`;
  return {
    toolName,
    sampleMessage:
      normalized === "file does not exist" && !sampleMessage
        ? "file does not exist"
        : sampleMessage || "执行失败",
    normalizedKey,
  };
}

/**
 * Normalizes verbose provider-formatted tool titles (`"File ../../../Foo.swift"`,
 * `"Edit src/bar.ts"`, `"Run bash ..."`) into canonical tool names for error clustering.
 */
export function normalizeSubagentErrorToolName(rawToolName: string | undefined): string {
  const trimmed = (rawToolName ?? "").trim();
  if (!trimmed) return "tool";
  const hasNewline = /[\r\n]/.test(trimmed);
  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  const lower = singleLine.toLowerCase();

  if (
    /^(?:file|read)\s+\S+/i.test(singleLine) ||
    /^(?:read_file|view_file|view_file_outline|view_code_item|file_read|readfile)$/i.test(singleLine)
  ) {
    return "read_file";
  }

  if (
    /^(?:edit|write)\s+\S+/i.test(singleLine) ||
    /^(?:write_file|edit_file|replace_file_content|multi_replace_file_content|write_to_file|create_file|apply_patch|editfile|writefile)$/i.test(
      singleLine,
    )
  ) {
    return "write_file";
  }

  if (
    hasNewline ||
    /^run\s+(?:command|bash|shell)\b/i.test(singleLine) ||
    /^(?:run_command|run_shell_command|bash|shell|sh|zsh|exec|execute|terminal)$/i.test(singleLine) ||
    /^(?:cd|git|pnpm|npm|yarn|npx|python3?|node|cargo|ls|cat|rg|grep|find|curl|wget|mkdir|rm|cp|mv|sed|awk)\s+/i.test(
      singleLine,
    ) ||
    /(?:&&|\|\||;\s*\w|\|\s*\w)/.test(singleLine) ||
    (/^run\s+\S+\s+\S+/i.test(singleLine) &&
      !lower.startsWith("run invoke_subagent") &&
      !lower.startsWith("run manage_subagents"))
  ) {
    return "run_command";
  }

  return singleLine.slice(0, 64);
}

export type ClusteredToolTraceItem =
  | { kind: "step"; key: string; step: ToolExecutionStep; index: number }
  | {
      kind: "error_cluster";
      key: string;
      signature: string;
      toolName: string;
      sampleMessage: string;
      count: number;
      steps: ToolExecutionStep[];
      firstIndex: number;
      lastIndex: number;
    };

/**
 * Collapses consecutive (or, when `collapseNonAdjacent` is enabled, repeated) identical tool
 * errors into compact expandable clusters (e.g. `read_file 失败 × 38 · file does not exist`)
 * while preserving normal chronological steps intact.
 */
export function clusterRepeatedToolErrors(
  steps: readonly ToolExecutionStep[],
  opts?: { collapseNonAdjacent?: boolean },
): ClusteredToolTraceItem[] {
  const items: ClusteredToolTraceItem[] = [];
  if (steps.length === 0) return items;

  if (opts?.collapseNonAdjacent) {
    const clusterBySig = new Map<
      string,
      {
        signature: string;
        toolName: string;
        sampleMessage: string;
        steps: ToolExecutionStep[];
        firstIndex: number;
        lastIndex: number;
      }
    >();
    const order: Array<{ kind: "step"; index: number; step: ToolExecutionStep } | { kind: "sig"; sig: string }> = [];
    for (let i = 0; i < steps.length; i++) {
      const step = steps[i]!;
      const isErr = step.status === "error" || Boolean(step.isError);
      if (!isErr) {
        order.push({ kind: "step", index: i, step });
        continue;
      }
      const { toolName, sampleMessage, normalizedKey } = extractNormalizedToolErrorMessage(step);
      const existing = clusterBySig.get(normalizedKey);
      if (existing) {
        existing.steps.push(step);
        existing.lastIndex = i;
      } else {
        clusterBySig.set(normalizedKey, {
          signature: normalizedKey,
          toolName,
          sampleMessage,
          steps: [step],
          firstIndex: i,
          lastIndex: i,
        });
        order.push({ kind: "sig", sig: normalizedKey });
      }
    }
    for (const entry of order) {
      if (entry.kind === "step") {
        items.push({ kind: "step", key: entry.step.id, step: entry.step, index: entry.index });
      } else {
        const group = clusterBySig.get(entry.sig)!;
        if (group.steps.length === 1) {
          const single = group.steps[0]!;
          items.push({ kind: "step", key: single.id, step: single, index: group.firstIndex });
        } else {
          items.push({
            kind: "error_cluster",
            key: `cluster_${group.firstIndex}_${group.signature}`,
            signature: group.signature,
            toolName: group.toolName,
            sampleMessage: group.sampleMessage,
            count: group.steps.length,
            steps: group.steps,
            firstIndex: group.firstIndex,
            lastIndex: group.lastIndex,
          });
        }
      }
    }
    return items;
  }

  let i = 0;
  while (i < steps.length) {
    const step = steps[i]!;
    const isErr = step.status === "error" || Boolean(step.isError);
    if (!isErr) {
      items.push({ kind: "step", key: step.id, step, index: i });
      i += 1;
      continue;
    }
    const { toolName, sampleMessage, normalizedKey } = extractNormalizedToolErrorMessage(step);
    const run: ToolExecutionStep[] = [step];
    let j = i + 1;
    while (j < steps.length) {
      const next = steps[j]!;
      const nextErr = next.status === "error" || Boolean(next.isError);
      if (!nextErr) break;
      const nextInfo = extractNormalizedToolErrorMessage(next);
      if (nextInfo.normalizedKey !== normalizedKey) break;
      run.push(next);
      j += 1;
    }
    if (run.length >= 2) {
      items.push({
        kind: "error_cluster",
        key: `cluster_${i}_${normalizedKey}`,
        signature: normalizedKey,
        toolName,
        sampleMessage,
        count: run.length,
        steps: run,
        firstIndex: i,
        lastIndex: j - 1,
      });
    } else {
      items.push({ kind: "step", key: step.id, step, index: i });
    }
    i = j;
  }
  return items;
}

export type SubagentStreamItem =
  | {
      kind: "thought";
      key: string;
      seq: number;
      text: string;
      stepIndex?: number;
      createdAt: number;
    }
  | {
      kind: "message";
      key: string;
      seq: number;
      text: string;
      isFinalReport: boolean;
      stepIndex?: number;
      createdAt: number;
    }
  | { kind: "step"; key: string; seq: number; step: ToolExecutionStep }
  | {
      kind: "error_cluster";
      key: string;
      seq: number;
      signature: string;
      toolName: string;
      sampleMessage: string;
      count: number;
      steps: ToolExecutionStep[];
    };

/**
 * Builds an interleaved chronological subagent conversation + tool stream combining
 * `subagent_thought`, `subagent_message`, and paired `tool_call`/`tool_result` bursts
 * (collapsing repeated tool errors within each burst, or across the whole trace when `onlyErrors` is true).
 */
export function buildSubagentConversationStream(
  events: readonly DurableEventRecord[],
  opts?: { onlyErrors?: boolean; searchQuery?: string },
): { items: SubagentStreamItem[]; toolStepCount: number; errorStepCount: number } {
  if (events.length === 0) {
    return { items: [], toolStepCount: 0, errorStepCount: 0 };
  }
  const onlyErrors = Boolean(opts?.onlyErrors);
  const q = (opts?.searchQuery ?? "").trim().toLowerCase();
  const sorted = [...events].sort((a, b) => a.seq - b.seq);

  const matchesToolQuery = (step: ToolExecutionStep): boolean => {
    if (!q) return true;
    const hay = `${step.name} ${step.label} ${step.detail} ${formatToolPayload(step.input)} ${step.output ?? ""}`.toLowerCase();
    return hay.includes(q);
  };

  if (onlyErrors) {
    const toolEvents = sorted.filter((e) => e.kind === "tool_call" || e.kind === "tool_result");
    const turns = buildConversationTimeline(toolEvents);
    const allSteps = turns.flatMap((t) => t.tools);
    const errorSteps = allSteps.filter((s) => (s.status === "error" || Boolean(s.isError)) && matchesToolQuery(s));
    const clustered = clusterRepeatedToolErrors(errorSteps, { collapseNonAdjacent: true });
    const items: SubagentStreamItem[] = clustered.map((c, idx) =>
      c.kind === "step"
        ? { kind: "step", key: c.key, seq: idx, step: c.step }
        : {
            kind: "error_cluster",
            key: c.key,
            seq: idx,
            signature: c.signature,
            toolName: c.toolName,
            sampleMessage: c.sampleMessage,
            count: c.count,
            steps: c.steps,
          },
    );
    return {
      items,
      toolStepCount: allSteps.length,
      errorStepCount: allSteps.filter((s) => s.status === "error" || Boolean(s.isError)).length,
    };
  }

  const items: SubagentStreamItem[] = [];
  let pendingToolEvents: DurableEventRecord[] = [];
  let toolStepCount = 0;
  let errorStepCount = 0;
  let burstSeq = 0;

  const flushToolBurst = () => {
    if (pendingToolEvents.length === 0) return;
    const baseSeq = pendingToolEvents[0]!.seq;
    const turns = buildConversationTimeline(pendingToolEvents);
    const burstSteps = turns.flatMap((t) => t.tools);
    toolStepCount += burstSteps.length;
    errorStepCount += burstSteps.filter((s) => s.status === "error" || Boolean(s.isError)).length;
    const filteredSteps = q ? burstSteps.filter(matchesToolQuery) : burstSteps;
    const clustered = clusterRepeatedToolErrors(filteredSteps, { collapseNonAdjacent: false });
    const bIdx = burstSeq++;
    for (const c of clustered) {
      if (c.kind === "step") {
        items.push({ kind: "step", key: `${bIdx}_${c.key}`, seq: baseSeq, step: c.step });
      } else {
        items.push({
          kind: "error_cluster",
          key: `${bIdx}_${c.key}`,
          seq: baseSeq,
          signature: c.signature,
          toolName: c.toolName,
          sampleMessage: c.sampleMessage,
          count: c.count,
          steps: c.steps,
        });
      }
    }
    pendingToolEvents = [];
  };

  for (const ev of sorted) {
    if (ev.kind === "subagent_thought") {
      flushToolBurst();
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      const text = typeof p.text === "string" ? p.text.trim() : "";
      if (!text) continue;
      if (q && !text.toLowerCase().includes(q)) continue;
      items.push({
        kind: "thought",
        key: ev.eventId || `thought_${ev.seq}`,
        seq: ev.seq,
        text,
        ...(typeof p.stepIndex === "number" ? { stepIndex: p.stepIndex } : {}),
        createdAt: ev.createdAt,
      });
    } else if (ev.kind === "subagent_message") {
      flushToolBurst();
      const p = (ev.payload ?? {}) as Record<string, unknown>;
      const text = typeof p.text === "string" ? p.text.trim() : "";
      if (!text) continue;
      if (q && !text.toLowerCase().includes(q)) continue;
      items.push({
        kind: "message",
        key: ev.eventId || `message_${ev.seq}`,
        seq: ev.seq,
        text,
        isFinalReport: p.isFinalReport === true,
        ...(typeof p.stepIndex === "number" ? { stepIndex: p.stepIndex } : {}),
        createdAt: ev.createdAt,
      });
    } else if (ev.kind === "tool_call" || ev.kind === "tool_result") {
      pendingToolEvents.push(ev);
    }
  }
  flushToolBurst();

  return { items, toolStepCount, errorStepCount };
}

function parseErrorGroupsPayload(raw: unknown): SubagentErrorGroup[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const groups: SubagentErrorGroup[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const obj = item as Record<string, unknown>;
    const key = typeof obj.key === "string" ? obj.key.trim() : "";
    const count = typeof obj.count === "number" && Number.isFinite(obj.count) ? Math.max(0, Math.trunc(obj.count)) : 0;
    if (!key || count <= 0) continue;
    groups.push({
      key,
      count,
      ...(typeof obj.toolName === "string" && obj.toolName.trim() ? { toolName: obj.toolName.trim() } : {}),
      ...(typeof obj.sampleMessage === "string" && obj.sampleMessage.trim()
        ? { sampleMessage: obj.sampleMessage.trim() }
        : {}),
    });
  }
  return groups;
}

function parseSubagentUsagePayload(raw: unknown): SubagentUsageMetrics | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const obj = raw as Record<string, unknown>;
  const inputTokens =
    typeof obj.inputTokens === "number" && Number.isFinite(obj.inputTokens) ? obj.inputTokens : undefined;
  const outputTokens =
    typeof obj.outputTokens === "number" && Number.isFinite(obj.outputTokens) ? obj.outputTokens : undefined;
  const cachedTokens =
    typeof obj.cachedTokens === "number" && Number.isFinite(obj.cachedTokens) ? obj.cachedTokens : undefined;
  if (inputTokens === undefined && outputTokens === undefined && cachedTokens === undefined) return undefined;
  return {
    ...(inputTokens !== undefined ? { inputTokens } : {}),
    ...(outputTokens !== undefined ? { outputTokens } : {}),
    ...(cachedTokens !== undefined ? { cachedTokens } : {}),
  };
}

function parseStringArrayPayload(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const vals = raw.filter((v): v is string => typeof v === "string" && v.trim().length > 0).map((v) => v.trim());
  return vals.length > 0 ? vals : undefined;
}

function mapSummaryStatusToLaneStatus(status: SubagentSummaryRecord["status"] | string): NativeSubagentLane["status"] {
  const s = String(status || "").trim().toLowerCase();
  if (s === "running") return "running";
  if (s === "error" || s === "failed") return "error";
  if (s === "cancelled" || s === "canceled") return "cancelled";
  return "done";
}

function computeLocalToolStats(tools: readonly ToolExecutionStep[]): {
  stepCount: number;
  successCount: number;
  errorCount: number;
  maxConsecutiveErrors: number;
  errorGroups: SubagentErrorGroup[];
} {
  let successCount = 0;
  let errorCount = 0;
  let curConsec = 0;
  let maxConsecutiveErrors = 0;
  const groupMap = new Map<string, SubagentErrorGroup>();

  for (const step of tools) {
    const isErr = step.status === "error" || Boolean(step.isError);
    if (isErr) {
      errorCount += 1;
      curConsec += 1;
      if (curConsec > maxConsecutiveErrors) maxConsecutiveErrors = curConsec;
      const { normalizedKey, sampleMessage } = extractNormalizedToolErrorMessage(step);
      const existing = groupMap.get(normalizedKey);
      if (existing) {
        existing.count += 1;
      } else {
        groupMap.set(normalizedKey, {
          key: normalizedKey,
          toolName: (step.name || step.label || "tool").trim(),
          count: 1,
          sampleMessage,
        });
      }
    } else {
      curConsec = 0;
      if (step.status === "done") successCount += 1;
    }
  }
  const errorGroups = [...groupMap.values()].sort((a, b) => b.count - a.count);
  return {
    stepCount: tools.length,
    successCount,
    errorCount,
    maxConsecutiveErrors,
    errorGroups,
  };
}

function mergeLaneFields(
  target: NativeSubagentLane,
  seed?: Partial<Omit<NativeSubagentLane, "subagentId" | "tools">>,
): void {
  if (!seed) return;
  if (seed.turnIndex !== undefined && target.turnIndex === undefined) target.turnIndex = seed.turnIndex;
  if (seed.role && (!target.role || target.role === formatFallbackSubagentRole(target.subagentId))) {
    target.role = seed.role.trim();
  }
  if (seed.agentType && !target.agentType) target.agentType = seed.agentType;
  if (seed.model && !target.model) target.model = seed.model;
  if (seed.promptPreview && !target.promptPreview) target.promptPreview = seed.promptPreview;
  if (seed.prompt && (!target.prompt || seed.prompt.length > target.prompt.length)) {
    target.prompt = seed.prompt;
  }
  if (seed.parentCallId && !target.parentCallId) target.parentCallId = seed.parentCallId;
  if (seed.summaryPreview && !target.summaryPreview) target.summaryPreview = seed.summaryPreview;
  if (seed.finalReport && (!target.finalReport || seed.finalReport.length > target.finalReport.length)) {
    target.finalReport = seed.finalReport;
  }
  if (seed.workspaceUris && seed.workspaceUris.length > 0 && (!target.workspaceUris || target.workspaceUris.length === 0)) {
    target.workspaceUris = [...seed.workspaceUris];
  }
  if (seed.startedAt && (!target.startedAt || seed.startedAt < target.startedAt)) {
    target.startedAt = seed.startedAt;
  }
  const finished = seed.completedAt ?? seed.finishedAt;
  if (finished && (!target.finishedAt || finished > target.finishedAt)) {
    target.finishedAt = finished;
    target.completedAt = finished;
  }
  if (seed.durationMs !== undefined && (target.durationMs === undefined || seed.durationMs > target.durationMs)) {
    target.durationMs = seed.durationMs;
  }
  if (seed.stepCount !== undefined && (target.stepCount === undefined || seed.stepCount > target.stepCount)) {
    target.stepCount = seed.stepCount;
  }
  if (seed.successCount !== undefined && (target.successCount === undefined || seed.successCount > target.successCount)) {
    target.successCount = seed.successCount;
  }
  if (seed.errorCount !== undefined && (target.errorCount === undefined || seed.errorCount > target.errorCount)) {
    target.errorCount = seed.errorCount;
  }
  if (seed.highErrorRate === true) {
    target.highErrorRate = true;
  }
  if (seed.errorGroups && seed.errorGroups.length > 0) {
    if (!target.errorGroups || seed.errorGroups.length >= target.errorGroups.length) {
      target.errorGroups = seed.errorGroups.map((g) => ({ ...g }));
    }
  }
  if (seed.currentAction !== undefined) {
    target.currentAction = seed.currentAction;
  }
  if (seed.thinkingPreview !== undefined) {
    target.thinkingPreview = seed.thinkingPreview;
  }
  if (seed.usage) {
    target.usage = { ...target.usage, ...seed.usage };
  }
  if (seed.errorMessage && !target.errorMessage) {
    target.errorMessage = seed.errorMessage;
  }
  if (seed.status && target.status === "running" && seed.status !== "running") {
    target.status = seed.status;
  }
}

export function subagentSummaryToLane(summary: SubagentSummaryRecord): NativeSubagentLane {
  const mappedStatus = mapSummaryStatusToLaneStatus(summary.status);
  return {
    subagentId: summary.subagentId,
    turnIndex: summary.turnIndex,
    role: summary.role?.trim() || formatFallbackSubagentRole(summary.subagentId),
    ...(summary.agentType ? { agentType: summary.agentType } : {}),
    ...(summary.model ? { model: summary.model } : {}),
    ...(summary.promptPreview ? { promptPreview: summary.promptPreview } : {}),
    ...(summary.prompt ? { prompt: summary.prompt } : {}),
    ...(summary.parentCallId ? { parentCallId: summary.parentCallId } : {}),
    status: mappedStatus,
    startedAt: summary.startedAt,
    ...(summary.completedAt !== undefined ? { finishedAt: summary.completedAt, completedAt: summary.completedAt } : {}),
    ...(summary.durationMs !== undefined ? { durationMs: summary.durationMs } : {}),
    stepCount: summary.stepCount,
    successCount: summary.successCount,
    errorCount: summary.errorCount,
    highErrorRate: summary.highErrorRate,
    errorGroups: summary.errorGroups.map((g) => ({ ...g })),
    ...(summary.currentAction ? { currentAction: summary.currentAction } : {}),
    ...(summary.thinkingPreview ? { thinkingPreview: summary.thinkingPreview } : {}),
    ...(summary.summaryPreview ? { summaryPreview: summary.summaryPreview } : {}),
    ...(summary.finalReport ? { finalReport: summary.finalReport } : {}),
    ...(summary.workspaceUris && summary.workspaceUris.length > 0
      ? { workspaceUris: [...summary.workspaceUris] }
      : {}),
    ...(summary.usage ? { usage: { ...summary.usage } } : {}),
    tools: [],
  };
}

function extractSpawnToolSubagentInfo(step: ToolExecutionStep): {
  subagentId?: string;
  role?: string;
  agentType?: string;
  model?: string;
  prompt?: string;
  promptPreview?: string;
} | null {
  if (!NATIVE_SUBAGENT_SPAWN_TOOL_RE.test(step.name.trim())) return null;
  const unwrapped = unwrapToolInput(step.input);
  const pick = (...keys: string[]): string | undefined => {
    const val = pickCaseInsensitiveString(unwrapped, ...keys);
    return val || undefined;
  };
  const role =
    step.subagentRole ||
    pick("Role", "role", "name", "Name", "description", "subagent_type", "TypeName", "type");
  const agentType = pick("TypeName", "typeName", "subagent_type", "agentType", "type");
  const model = pick("Model", "model");
  const fullPrompt = pick("Prompt", "prompt", "brief", "Brief", "task", "Task");
  const promptPreview =
    step.subagentPromptPreview || fullPrompt?.replace(/\s+/g, " ").slice(0, 220);
  let subagentId = step.subagentId || pick("subagentId", "conversationId", "agentId");
  if (!subagentId && step.output) {
    const outObj = unwrapToolInput(step.output);
    const outId = pickCaseInsensitiveString(
      outObj,
      "subagentId",
      "conversationId",
      "conversation_id",
      "agentId",
      "workerId",
    );
    if (outId) subagentId = outId;
    if (!subagentId) {
      const m = SUBAGENT_OUTPUT_UUID_RE.exec(step.output);
      if (m?.[1]) subagentId = m[1];
    }
  }
  return {
    ...(subagentId ? { subagentId } : {}),
    ...(role ? { role } : {}),
    ...(agentType ? { agentType } : {}),
    ...(model ? { model } : {}),
    ...(fullPrompt ? { prompt: fullPrompt } : {}),
    ...(promptPreview ? { promptPreview } : {}),
  };
}

/**
 * Separates parent conversation tool steps from provider-native subagent child tool steps
 * (`isSubagentTool === true` or `<uuid>:<innerCallId>` prefixed callIds) and groups child steps
 * into parallel `NativeSubagentLane[]` swimlanes with isolated step counts, status, and durations.
 */
export function groupSubagentToolSteps(
  tools: readonly ToolExecutionStep[],
  explicitLanes?: readonly NativeSubagentLane[],
): { parentTools: ToolExecutionStep[]; lanes: NativeSubagentLane[] } {
  const parentTools: ToolExecutionStep[] = [];
  const lanesById = new Map<string, NativeSubagentLane>();
  const laneOrder: string[] = [];

  const ensureLane = (
    subagentId: string,
    seed?: Partial<Omit<NativeSubagentLane, "subagentId" | "tools">>,
  ): NativeSubagentLane => {
    let lane = lanesById.get(subagentId);
    if (!lane) {
      lane = {
        subagentId,
        ...(seed?.turnIndex !== undefined ? { turnIndex: seed.turnIndex } : {}),
        role: seed?.role?.trim() || formatFallbackSubagentRole(subagentId),
        ...(seed?.agentType ? { agentType: seed.agentType } : {}),
        ...(seed?.model ? { model: seed.model } : {}),
        ...(seed?.promptPreview ? { promptPreview: seed.promptPreview } : {}),
        ...(seed?.prompt ? { prompt: seed.prompt } : {}),
        ...(seed?.parentCallId ? { parentCallId: seed.parentCallId } : {}),
        status: seed?.status ?? "running",
        startedAt: seed?.startedAt ?? 0,
        ...(seed?.completedAt ?? seed?.finishedAt
          ? { finishedAt: seed?.completedAt ?? seed?.finishedAt, completedAt: seed?.completedAt ?? seed?.finishedAt }
          : {}),
        ...(seed?.durationMs !== undefined ? { durationMs: seed.durationMs } : {}),
        ...(seed?.stepCount !== undefined ? { stepCount: seed.stepCount } : {}),
        ...(seed?.successCount !== undefined ? { successCount: seed.successCount } : {}),
        ...(seed?.errorCount !== undefined ? { errorCount: seed.errorCount } : {}),
        ...(seed?.highErrorRate !== undefined ? { highErrorRate: seed.highErrorRate } : {}),
        ...(seed?.errorGroups ? { errorGroups: seed.errorGroups.map((g) => ({ ...g })) } : {}),
        ...(seed?.currentAction ? { currentAction: seed.currentAction } : {}),
        ...(seed?.thinkingPreview ? { thinkingPreview: seed.thinkingPreview } : {}),
        ...(seed?.summaryPreview ? { summaryPreview: seed.summaryPreview } : {}),
        ...(seed?.finalReport ? { finalReport: seed.finalReport } : {}),
        ...(seed?.workspaceUris ? { workspaceUris: [...seed.workspaceUris] } : {}),
        ...(seed?.usage ? { usage: { ...seed.usage } } : {}),
        ...(seed?.errorMessage ? { errorMessage: seed.errorMessage } : {}),
        tools: [],
      };
      lanesById.set(subagentId, lane);
      laneOrder.push(subagentId);
      return lane;
    }
    mergeLaneFields(lane, seed);
    return lane;
  };

  for (const explicit of explicitLanes ?? []) {
    const lane = ensureLane(explicit.subagentId, explicit);
    if (explicit.tools.length > 0) {
      const seenIds = new Set(lane.tools.map((t) => t.id));
      for (const t of explicit.tools) {
        if (!seenIds.has(t.id)) {
          lane.tools.push(t);
          seenIds.add(t.id);
        }
      }
    }
  }

  // First pass: capture spawn tool metadata so child steps inherit role, agentType, model & prompt
  const spawnMetaBySubagentId = new Map<
    string,
    {
      role?: string;
      agentType?: string;
      model?: string;
      prompt?: string;
      promptPreview?: string;
      parentCallId: string;
      startedAt?: number;
      finishedAt?: number;
      status?: NativeSubagentLane["status"];
      summaryPreview?: string;
    }
  >();
  for (const step of tools) {
    const parsedPrefix = parseSubagentCallIdPrefix(step.callId);
    const isChild = Boolean(step.isSubagentTool || parsedPrefix);
    if (isChild) continue;
    const spawnInfo = extractSpawnToolSubagentInfo(step);
    if (spawnInfo?.subagentId) {
      spawnMetaBySubagentId.set(spawnInfo.subagentId, {
        ...(spawnInfo.role ? { role: spawnInfo.role } : {}),
        ...(spawnInfo.agentType ? { agentType: spawnInfo.agentType } : {}),
        ...(spawnInfo.model ? { model: spawnInfo.model } : {}),
        ...(spawnInfo.prompt ? { prompt: spawnInfo.prompt } : {}),
        ...(spawnInfo.promptPreview ? { promptPreview: spawnInfo.promptPreview } : {}),
        parentCallId: step.callId,
        ...(step.subagentStartedAt ?? step.createdAt
          ? { startedAt: step.subagentStartedAt ?? step.createdAt }
          : {}),
        ...(step.subagentFinishedAt ? { finishedAt: step.subagentFinishedAt } : {}),
        ...(step.subagentStatus ? { status: step.subagentStatus } : {}),
        ...(step.subagentSummaryPreview ? { summaryPreview: step.subagentSummaryPreview } : {}),
      });
    }
  }

  // Second pass: partition parent tools vs subagent child tools
  for (const step of tools) {
    const parsedPrefix = parseSubagentCallIdPrefix(step.callId);
    const isChild = Boolean(step.isSubagentTool || parsedPrefix);
    const subId = isChild ? (step.subagentId || parsedPrefix?.subagentId) : undefined;
    if (isChild && subId) {
      const spawnMeta = spawnMetaBySubagentId.get(subId);
      const lane = ensureLane(subId, {
        role: step.subagentRole || spawnMeta?.role,
        agentType: spawnMeta?.agentType,
        model: spawnMeta?.model,
        prompt: spawnMeta?.prompt,
        promptPreview: step.subagentPromptPreview || spawnMeta?.promptPreview,
        parentCallId: spawnMeta?.parentCallId,
        startedAt: step.subagentStartedAt ?? spawnMeta?.startedAt ?? step.createdAt ?? 0,
        finishedAt: step.subagentFinishedAt ?? spawnMeta?.finishedAt,
        status: step.subagentStatus ?? spawnMeta?.status,
        summaryPreview: step.subagentSummaryPreview ?? spawnMeta?.summaryPreview,
      });
      if (!lane.tools.some((t) => t.id === step.id)) {
        lane.tools.push(step);
      }
      continue;
    }
    parentTools.push(step);
  }

  // Ensure any spawned subagent with explicit subagentStatus/metadata (even before child tools arrive)
  // is surfaced if it already has an explicit lane OR has a known subagentId from spawn metadata
  for (const [subId, meta] of spawnMetaBySubagentId.entries()) {
    if (lanesById.has(subId) || meta.status) {
      ensureLane(subId, {
        role: meta.role,
        agentType: meta.agentType,
        model: meta.model,
        prompt: meta.prompt,
        promptPreview: meta.promptPreview,
        parentCallId: meta.parentCallId,
        startedAt: meta.startedAt ?? 0,
        finishedAt: meta.finishedAt,
        status: meta.status ?? "running",
        summaryPreview: meta.summaryPreview,
      });
    }
  }

  const lanes = laneOrder.map((id) => {
    const lane = lanesById.get(id)!;
    // Derive lane status, error stats & duration from tools when not explicitly finalized
    const hasRunning = lane.tools.some((t) => t.status === "running");
    const hasCancelled = lane.tools.some((t) => t.status === "cancelled");
    const allErrored = lane.tools.length > 0 && lane.tools.every((t) => t.status === "error");
    if (hasRunning) {
      lane.status = "running";
    } else if (lane.status === "running" && lane.tools.length > 0) {
      lane.status = hasCancelled ? "cancelled" : allErrored ? "error" : "done";
    }
    if (lane.tools.length > 0) {
      const localStats = computeLocalToolStats(lane.tools);
      lane.stepCount = Math.max(lane.stepCount ?? 0, localStats.stepCount);
      lane.successCount = Math.max(lane.successCount ?? 0, localStats.successCount);
      lane.errorCount = Math.max(lane.errorCount ?? 0, localStats.errorCount);
      if (
        lane.highErrorRate !== true &&
        isHighErrorRate(lane.stepCount, lane.errorCount, localStats.maxConsecutiveErrors)
      ) {
        lane.highErrorRate = true;
      }
      if (!lane.errorGroups || lane.errorGroups.length === 0) {
        if (localStats.errorGroups.length > 0) {
          lane.errorGroups = localStats.errorGroups;
        }
      }
    } else {
      const effectiveSteps = lane.stepCount ?? 0;
      const effectiveErrors = lane.errorCount ?? 0;
      if (lane.highErrorRate === undefined) {
        lane.highErrorRate = isHighErrorRate(effectiveSteps, effectiveErrors);
      }
    }
    if (lane.durationMs === undefined) {
      const endTs = lane.completedAt ?? lane.finishedAt;
      if (lane.startedAt > 0 && endTs && endTs >= lane.startedAt) {
        lane.durationMs = endTs - lane.startedAt;
      } else {
        const summed = lane.tools.reduce((acc, t) => acc + (t.durationMs ?? 0), 0);
        if (summed > 0) lane.durationMs = summed;
      }
    }
    return lane;
  });

  return { parentTools, lanes };
}

/**
 * Extracts all native provider subagent lanes across a session's conversation turns
 * (for surfacing alongside cross-bot delegations in `InspectorCollaborationPanel`).
 */
export function extractNativeSubagentLanesFromTurns(
  turns: readonly ConversationTurn[],
): NativeSubagentLane[] {
  const mergedById = new Map<string, NativeSubagentLane>();
  const order: string[] = [];
  for (const turn of turns) {
    const { lanes } = groupSubagentToolSteps(turn.tools, turn.subagents);
    for (const lane of lanes) {
      const existing = mergedById.get(lane.subagentId);
      if (!existing) {
        mergedById.set(lane.subagentId, { ...lane, tools: [...lane.tools] });
        order.push(lane.subagentId);
      } else {
        const seen = new Set(existing.tools.map((t) => t.id));
        for (const t of lane.tools) {
          if (!seen.has(t.id)) {
            existing.tools.push(t);
            seen.add(t.id);
          }
        }
        mergeLaneFields(existing, lane);
      }
    }
  }
  return order.map((id) => mergedById.get(id)!);
}

function settleTurnAsCancelled(turn: ConversationTurn): void {
  turn.cancelled = true;
  for (const step of turn.tools) {
    if (step.status === "running") {
      step.status = "cancelled";
    }
    if (step.subagentStatus === "running") {
      step.subagentStatus = "cancelled";
    }
  }
  for (const lane of turn.subagents ?? []) {
    if (lane.status === "running") {
      lane.status = "cancelled";
    }
  }
  for (const appr of turn.approvals) {
    if (!appr.resolvedDecision) {
      appr.resolvedDecision = "cancelled";
      appr.cancelled = true;
    }
  }
  for (const tk of turn.takeovers) {
    if (tk.status === "waiting_human" || tk.status === "in_progress") {
      tk.status = "cancelled";
    }
  }
  for (const dec of turn.decisions) {
    if (dec.status === "pending") {
      dec.status = "superseded";
    }
  }
}

function settleTurnAsFailed(turn: ConversationTurn): void {
  for (const step of turn.tools) {
    if (step.status === "running") {
      step.status = "error";
    }
    if (step.subagentStatus === "running") {
      step.subagentStatus = "error";
    }
  }
  for (const lane of turn.subagents ?? []) {
    if (lane.status === "running") {
      lane.status = "error";
    }
  }
  for (const appr of turn.approvals) {
    if (!appr.resolvedDecision) {
      appr.resolvedDecision = "cancelled";
      appr.cancelled = true;
    }
  }
}

export function isNoticeOnlyTurn(turn: ConversationTurn): boolean {
  const hasNotices = (turn.wakeupNotices?.length ?? 0) > 0;
  if (!hasNotices) return false;
  return !Boolean(
    turn.userEvent ||
      turn.childReports.length > 0 ||
      turn.steers.length > 0 ||
      turn.tools.length > 0 ||
      (turn.narrationSegments?.length ?? 0) > 0 ||
      (turn.subagents?.length ?? 0) > 0 ||
      (turn.failovers?.length ?? 0) > 0 ||
      (turn.acpExtensions?.length ?? 0) > 0 ||
      turn.approvals.length > 0 ||
      turn.takeovers.length > 0 ||
      turn.decisions.length > 0 ||
      turn.delegations.length > 0 ||
      turn.thinkingText ||
      turn.assistantFinal ||
      turn.error ||
      turn.cancelled ||
      turn.checkpoint,
  );
}

function isTurnNonEmpty(turn: ConversationTurn): boolean {
  return Boolean(
    turn.userEvent ||
      turn.childReports.length > 0 ||
      turn.steers.length > 0 ||
      turn.tools.length > 0 ||
      (turn.narrationSegments?.length ?? 0) > 0 ||
      (turn.subagents?.length ?? 0) > 0 ||
      (turn.failovers?.length ?? 0) > 0 ||
      (turn.acpExtensions?.length ?? 0) > 0 ||
      turn.approvals.length > 0 ||
      turn.takeovers.length > 0 ||
      turn.decisions.length > 0 ||
      turn.delegations.length > 0 ||
      turn.thinkingText ||
      turn.assistantFinal ||
      turn.error ||
      turn.checkpoint ||
      (turn.wakeupNotices?.length ?? 0) > 0,
  );
}

/**
 * Transforms raw durable `session_events` + child delegation sessions into a structured
 * turn-by-turn conversation timeline (paired tools, inline approvals, browser takeovers,
 * delegations, checkpoints, rollback truncation, generation superseding, child_report events,
 * and cancelled cleanup).
 */
export function buildConversationTimeline(
  events: DurableEventRecord[],
  childSessions: SessionSummary[] = [],
  subagentSummaries?: readonly SubagentSummaryRecord[],
): ConversationTurn[] {
  const turns = new Map<number, ConversationTurn>();
  const getTurn = (turnIndex: number, generation?: number): ConversationTurn => {
    let t = turns.get(turnIndex);
    if (!t) {
      t = {
        turnIndex,
        ...(typeof generation === "number" ? { generation } : {}),
        childReports: [],
        steers: [],
        tools: [],
        narrationSegments: [],
        subagents: [],
        failovers: [],
        acpExtensions: [],
        approvals: [],
        takeovers: [],
        decisions: [],
        delegations: [],
      };
      turns.set(turnIndex, t);
    }
    return t;
  };

  const resolvedApprovals = new Map<string, string>();
  const resolvedTakeovers = new Map<
    string,
    {
      status: BrowserTakeoverStatus;
      resolvedBy?: string;
      resolvedUrl?: string;
      ssoStatus?: BrowserSsoStatus;
      resolutionNote?: string;
      resolvedAt: number;
    }
  >();
  const resolvedDecisions = new Map<
    string,
    {
      status: DecisionStatus;
      selectedOptionIds?: string[];
      selectedLabels?: string[];
      customText?: string;
      answeredBy?: string;
      reason?: string;
      answeredAt: number;
    }
  >();
  for (const evt of events) {
    if (evt.kind === "approval_res") {
      const id = String(evt.payload?.approvalId ?? "");
      if (id) resolvedApprovals.set(id, String(evt.payload?.decision ?? "resolved"));
    } else if (evt.kind === "browser_takeover_res") {
      const p = evt.payload ?? {};
      const id = String(p.takeoverId ?? p.id ?? "");
      if (id) {
        const ssoStatus = normalizeSsoStatus(p.ssoStatus);
        resolvedTakeovers.set(id, {
          status: normalizeTakeoverStatus(p.status, "completed"),
          ...(typeof p.resolvedBy === "string" && p.resolvedBy.trim()
            ? { resolvedBy: p.resolvedBy.trim() }
            : {}),
          ...(typeof p.resolvedUrl === "string" && p.resolvedUrl.trim()
            ? { resolvedUrl: p.resolvedUrl.trim() }
            : {}),
          ...(ssoStatus ? { ssoStatus } : {}),
          ...(typeof p.resolutionNote === "string" && p.resolutionNote.trim()
            ? { resolutionNote: p.resolutionNote.trim() }
            : {}),
          resolvedAt: evt.createdAt,
        });
      }
    } else if (evt.kind === "decision_answered" || evt.kind === "decision_dismissed") {
      const p = evt.payload ?? {};
      const id = String(p.decisionId ?? p.id ?? "");
      if (id) {
        const rawStatus = String(p.status ?? (evt.kind === "decision_answered" ? "answered" : "dismissed"));
        const status: DecisionStatus =
          rawStatus === "answered" || rawStatus === "dismissed" || rawStatus === "superseded"
            ? rawStatus
            : evt.kind === "decision_answered"
              ? "answered"
              : "dismissed";
        resolvedDecisions.set(id, {
          status,
          ...(Array.isArray(p.selectedOptionIds)
            ? { selectedOptionIds: p.selectedOptionIds.filter((x): x is string => typeof x === "string") }
            : {}),
          ...(Array.isArray(p.selectedLabels)
            ? { selectedLabels: p.selectedLabels.filter((x): x is string => typeof x === "string") }
            : {}),
          ...(typeof p.customText === "string" && p.customText.trim()
            ? { customText: p.customText.trim() }
            : {}),
          ...(typeof p.answeredBy === "string" && p.answeredBy.trim()
            ? { answeredBy: p.answeredBy.trim() }
            : {}),
          ...(typeof p.reason === "string" && p.reason.trim()
            ? { reason: p.reason.trim() }
            : {}),
          answeredAt: typeof p.answeredAt === "number" ? p.answeredAt : evt.createdAt,
        });
      }
    }
  }

  const toolsByCallId = new Map<string, ToolExecutionStep>();

  for (const evt of events) {
    const p = evt.payload ?? {};
    if (p.superseded === true) continue;
    if (evt.kind === "session_title_updated") continue;

    // Handle explicit rollback truncation (P0-09): drop all turns > targetTurnIndex
    if (evt.kind === "rollback") {
      const rawTarget = p.targetTurnIndex ?? p.toTurnIndex ?? p.turnIndex ?? evt.turnIndex ?? 0;
      const targetTurnIndex = Number.isFinite(Number(rawTarget)) ? Number(rawTarget) : 0;
      for (const [ti, existingTurn] of [...turns.entries()]) {
        if (ti > targetTurnIndex) {
          for (const step of existingTurn.tools) {
            toolsByCallId.delete(step.callId);
          }
          turns.delete(ti);
        }
      }
      continue;
    }

    // Session/job cancellation & failure lifecycle handling (P0-11)
    if (evt.kind === "cancelled" || evt.kind === "job_state") {
      const state = evt.kind === "cancelled" ? "cancelled" : String(p.state ?? "").toLowerCase();
      if (state === "cancelled" || state === "canceled") {
        const target = evt.turnIndex > 0 ? turns.get(evt.turnIndex) : undefined;
        if (target) {
          settleTurnAsCancelled(target);
        }
        // Settle any prior turn left with running tools or pending approvals
        for (const existingTurn of turns.values()) {
          const hasOpenTool = existingTurn.tools.some((s) => s.status === "running");
          const hasOpenApproval = existingTurn.approvals.some((a) => !a.resolvedDecision);
          if (hasOpenTool || hasOpenApproval) {
            settleTurnAsCancelled(existingTurn);
          }
        }
      } else if (state === "failed" || state === "error") {
        const target = evt.turnIndex > 0 ? turns.get(evt.turnIndex) : undefined;
        if (target) {
          settleTurnAsFailed(target);
        }
        for (const existingTurn of turns.values()) {
          const hasOpenTool = existingTurn.tools.some((s) => s.status === "running");
          const hasOpenApproval = existingTurn.approvals.some((a) => !a.resolvedDecision);
          if (hasOpenTool || hasOpenApproval) {
            settleTurnAsFailed(existingTurn);
          }
        }
      } else if (state === "interrupted_unknown") {
        const target =
          evt.turnIndex > 0
            ? getTurn(evt.turnIndex, evt.generation)
            : turns.get(evt.turnIndex);
        if (target) {
          settleTurnAsFailed(target);
          if (!target.assistantFinal && !target.error) {
            const rawReason =
              typeof p.reason === "string" && p.reason.trim().length > 0
                ? p.reason.trim()
                : "INTERRUPTED_UNKNOWN";
            const rawMessage =
              typeof p.message === "string" && p.message.trim().length > 0
                ? p.message.trim()
                : "Node reconnected without active run; retired without blind replay";
            const partialText =
              typeof p.partialText === "string" && p.partialText.trim().length > 0
                ? p.partialText
                : undefined;
            target.error = {
              eventId: evt.eventId,
              code: rawReason.toUpperCase(),
              message: rawMessage,
              ...(partialText !== undefined ? { partialText } : {}),
            };
          }
        }
        for (const existingTurn of turns.values()) {
          const hasOpenTool = existingTurn.tools.some((s) => s.status === "running");
          const hasOpenApproval = existingTurn.approvals.some((a) => !a.resolvedDecision);
          if (hasOpenTool || hasOpenApproval) {
            settleTurnAsFailed(existingTurn);
          }
        }
      }
      continue;
    }

    // If a fresh turn re-executes at the same turnIndex under a newer generation after rollback,
    // replace the superseded turn cleanly so old and new events never merge (P0-09).
    if (evt.kind === "user_msg" || evt.kind === "child_report") {
      const existing = turns.get(evt.turnIndex);
      if (
        existing &&
        typeof existing.generation === "number" &&
        typeof evt.generation === "number" &&
        evt.generation > existing.generation
      ) {
        for (const step of existing.tools) {
          toolsByCallId.delete(step.callId);
        }
        turns.delete(evt.turnIndex);
      }
    }

    const turn = getTurn(evt.turnIndex, evt.generation);

    switch (evt.kind) {
      case "user_msg": {
        const rawArtifacts = Array.isArray(p.artifacts) ? (p.artifacts as UploadedArtifactRef[]) : [];
        const clientMessageId =
          typeof p.clientMessageId === "string" && p.clientMessageId.trim().length > 0
            ? p.clientMessageId.trim()
            : undefined;
        turn.userEvent = {
          eventId: evt.eventId,
          text: String(p.text ?? ""),
          permissionLevel: String(p.permissionLevel ?? "L1"),
          artifacts: rawArtifacts,
          createdAt: evt.createdAt,
          ...(clientMessageId ? { clientMessageId } : {}),
        };
        break;
      }
      case "child_report": {
        if (Array.isArray(p.reports) && p.reports.length > 0) {
          for (const rawItem of p.reports) {
            if (!rawItem || typeof rawItem !== "object") continue;
            const r = rawItem as Record<string, unknown>;
            turn.childReports.push({
              eventId: evt.eventId,
              botName: String(r.botName ?? r.fromBot ?? "子 Bot"),
              ...(typeof r.childSessionId === "string" ? { childSessionId: r.childSessionId } : {}),
              ...(typeof r.status === "string" ? { status: r.status } : {}),
              body: String(r.summaryText ?? r.text ?? r.body ?? ""),
              createdAt: evt.createdAt,
            });
          }
          break;
        }
        const rawBody = String(p.summaryText ?? p.text ?? p.body ?? "");
        const parsed = parseChildReport(rawBody);
        if (parsed.isChildReport) {
          for (const r of parsed.reports) {
            turn.childReports.push({
              eventId: evt.eventId,
              botName: r.botName,
              childSessionId: r.childSessionId ?? (typeof p.childSessionId === "string" ? p.childSessionId : undefined),
              status: r.status ?? (typeof p.status === "string" ? p.status : undefined),
              body: r.body,
              createdAt: evt.createdAt,
            });
          }
        } else {
          turn.childReports.push({
            eventId: evt.eventId,
            botName: String(p.botName ?? p.fromBot ?? "子 Bot"),
            ...(typeof p.childSessionId === "string" ? { childSessionId: p.childSessionId } : {}),
            ...(typeof p.status === "string" ? { status: p.status } : {}),
            body: rawBody,
            createdAt: evt.createdAt,
          });
        }
        break;
      }
      case "user_steer":
      case "steer": {
        const rawArtifacts = Array.isArray(p.artifacts)
          ? (p.artifacts as UploadedArtifactRef[])
          : undefined;
        const mode = typeof p.mode === "string" ? p.mode : undefined;
        const steerId = typeof p.steerId === "string" && p.steerId.trim() ? p.steerId.trim() : undefined;
        const runId = typeof p.runId === "string" && p.runId.trim() ? p.runId.trim() : undefined;
        const status: TurnSteerStatus = mode === "native_steer" ? "consumed" : "queued";
        turn.steers.push({
          eventId: evt.eventId,
          ...(steerId ? { steerId } : {}),
          ...(runId ? { runId } : {}),
          ...(mode ? { mode } : {}),
          text: String(p.text ?? ""),
          ...(rawArtifacts && rawArtifacts.length > 0 ? { artifacts: rawArtifacts } : {}),
          status,
          ...(status === "consumed" ? { consumedAt: evt.createdAt } : {}),
          createdAt: evt.createdAt,
        });
        break;
      }
      case "steer_consumed": {
        const consumedSteerId =
          typeof p.steerId === "string" && p.steerId.trim() ? p.steerId.trim() : null;
        const consumedRunId =
          typeof p.runId === "string" && p.runId.trim() ? p.runId.trim() : null;
        const consumedMode =
          typeof p.mode === "string" && p.mode.trim() ? p.mode.trim() : undefined;
        const consumedAt =
          typeof p.consumedAt === "number" && Number.isFinite(p.consumedAt)
            ? p.consumedAt
            : evt.createdAt;
        const match = consumedSteerId
          ? turn.steers.find((s) => s.steerId === consumedSteerId && s.status === "queued")
          : turn.steers.find(
              (s) =>
                s.status === "queued" &&
                (!consumedRunId || !s.runId || s.runId === consumedRunId),
            );
        if (match) {
          match.status = "consumed";
          match.consumedAt = consumedAt;
          if (consumedMode) {
            match.mode = consumedMode;
          }
        }
        break;
      }
      case "steer_recovered": {
        const eventIds = Array.isArray(p.steerEventIds)
          ? p.steerEventIds.filter((v): v is string => typeof v === "string")
          : [];
        const steerIds = Array.isArray(p.steerIds)
          ? p.steerIds.filter((v): v is string => typeof v === "string")
          : [];
        const recoveredRunId =
          typeof p.recoveredRunId === "string" && p.recoveredRunId.trim()
            ? p.recoveredRunId.trim()
            : undefined;
        for (const t of turns.values()) {
          for (const s of t.steers) {
            if (
              eventIds.includes(s.eventId) ||
              (s.steerId && steerIds.includes(s.steerId))
            ) {
              s.status = "recovered";
              s.recoveredAt = evt.createdAt;
              if (recoveredRunId) s.recoveredRunId = recoveredRunId;
            }
          }
        }
        break;
      }
      case "subagent_spawn": {
        const subagentId = typeof p.subagentId === "string" ? p.subagentId.trim() : "";
        if (!subagentId) break;
        const role =
          typeof p.role === "string" && p.role.trim()
            ? p.role.trim()
            : formatFallbackSubagentRole(subagentId);
        const agentType = typeof p.agentType === "string" && p.agentType.trim() ? p.agentType.trim() : undefined;
        const model = typeof p.model === "string" && p.model.trim() ? p.model.trim() : undefined;
        const promptPreview =
          typeof p.promptPreview === "string" && p.promptPreview.trim() ? p.promptPreview.trim() : undefined;
        const prompt = typeof p.prompt === "string" && p.prompt.trim() ? p.prompt.trim() : undefined;
        const workspaceUris = parseStringArrayPayload(p.workspaceUris);
        const parentCallId =
          typeof p.parentCallId === "string" && p.parentCallId.trim() ? p.parentCallId.trim() : undefined;
        const startedAt =
          typeof p.startedAt === "number" && Number.isFinite(p.startedAt) && p.startedAt > 0
            ? p.startedAt
            : evt.createdAt;
        turn.subagents = turn.subagents ?? [];
        const existing = turn.subagents.find((s) => s.subagentId === subagentId);
        if (existing) {
          mergeLaneFields(existing, {
            turnIndex: turn.turnIndex,
            role,
            agentType,
            model,
            promptPreview,
            prompt,
            workspaceUris,
            parentCallId,
            startedAt,
          });
        } else {
          turn.subagents.push({
            subagentId,
            turnIndex: turn.turnIndex,
            role,
            ...(agentType ? { agentType } : {}),
            ...(model ? { model } : {}),
            ...(promptPreview ? { promptPreview } : {}),
            ...(prompt ? { prompt } : {}),
            ...(workspaceUris ? { workspaceUris } : {}),
            ...(parentCallId ? { parentCallId } : {}),
            status: "running",
            startedAt,
            tools: [],
          });
        }
        // Backfill spawn metadata onto matching tool steps already recorded in this turn
        for (const step of turn.tools) {
          if (step.subagentId === subagentId || (parentCallId && step.callId === parentCallId)) {
            step.subagentId = subagentId;
            if (role && !step.subagentRole) step.subagentRole = role;
            if (promptPreview && !step.subagentPromptPreview) step.subagentPromptPreview = promptPreview;
            if (!step.subagentStartedAt) step.subagentStartedAt = startedAt;
            if (!step.subagentStatus) step.subagentStatus = "running";
          }
        }
        break;
      }
      case "subagent_progress": {
        const subagentId = typeof p.subagentId === "string" ? p.subagentId.trim() : "";
        if (!subagentId) break;
        const stepCount =
          typeof p.stepCount === "number" && Number.isFinite(p.stepCount)
            ? Math.max(0, Math.trunc(p.stepCount))
            : undefined;
        const successCount =
          typeof p.successCount === "number" && Number.isFinite(p.successCount)
            ? Math.max(0, Math.trunc(p.successCount))
            : undefined;
        const errorCount =
          typeof p.errorCount === "number" && Number.isFinite(p.errorCount)
            ? Math.max(0, Math.trunc(p.errorCount))
            : undefined;
        const consecutiveErrorCount =
          typeof p.consecutiveErrorCount === "number" && Number.isFinite(p.consecutiveErrorCount)
            ? Math.max(0, Math.trunc(p.consecutiveErrorCount))
            : 0;
        const currentAction =
          typeof p.currentAction === "string" && p.currentAction.trim()
            ? p.currentAction.trim()
            : undefined;
        const thinkingPreview =
          typeof p.thinkingPreview === "string" && p.thinkingPreview.trim()
            ? p.thinkingPreview.trim()
            : undefined;
        const errorGroups = parseErrorGroupsPayload(p.errorGroups);
        const usage = parseSubagentUsagePayload(p.usage);
        const highErrorRate =
          typeof p.highErrorRate === "boolean"
            ? p.highErrorRate
            : isHighErrorRate(stepCount ?? 0, errorCount ?? 0, consecutiveErrorCount);

        turn.subagents = turn.subagents ?? [];
        let existing = turn.subagents.find((s) => s.subagentId === subagentId);
        if (!existing) {
          existing = {
            subagentId,
            turnIndex: turn.turnIndex,
            role:
              typeof p.role === "string" && p.role.trim()
                ? p.role.trim()
                : formatFallbackSubagentRole(subagentId),
            status: "running",
            startedAt: evt.createdAt,
            tools: [],
          };
          turn.subagents.push(existing);
        }
        mergeLaneFields(existing, {
          turnIndex: turn.turnIndex,
          stepCount,
          successCount,
          errorCount,
          highErrorRate,
          errorGroups,
          currentAction,
          thinkingPreview,
          usage,
        });
        break;
      }
      case "subagent_done": {
        const subagentId = typeof p.subagentId === "string" ? p.subagentId.trim() : "";
        if (!subagentId) break;
        const rawStatus = typeof p.status === "string" ? p.status.trim().toLowerCase() : "completed";
        const mappedStatus: NativeSubagentLane["status"] =
          rawStatus === "failed" || rawStatus === "error"
            ? "error"
            : rawStatus === "cancelled" || rawStatus === "canceled"
              ? "cancelled"
              : "done";
        const durationMs = typeof p.durationMs === "number" && Number.isFinite(p.durationMs) ? p.durationMs : undefined;
        const startedAt =
          typeof p.startedAt === "number" && Number.isFinite(p.startedAt) && p.startedAt > 0
            ? p.startedAt
            : durationMs !== undefined
              ? Math.max(0, evt.createdAt - durationMs)
              : evt.createdAt;
        const completedAt =
          typeof p.completedAt === "number" && Number.isFinite(p.completedAt) && p.completedAt > 0
            ? p.completedAt
            : evt.createdAt;
        const summaryPreview =
          typeof p.summaryPreview === "string" && p.summaryPreview.trim()
            ? p.summaryPreview.trim()
            : undefined;
        const finalReport =
          typeof p.finalReport === "string" && p.finalReport.trim()
            ? p.finalReport.trim()
            : undefined;
        const parentCallId =
          typeof p.parentCallId === "string" && p.parentCallId.trim() ? p.parentCallId.trim() : undefined;
        const agentType = typeof p.agentType === "string" && p.agentType.trim() ? p.agentType.trim() : undefined;
        const model = typeof p.model === "string" && p.model.trim() ? p.model.trim() : undefined;
        const stepCount =
          typeof p.stepCount === "number" && Number.isFinite(p.stepCount)
            ? Math.max(0, Math.trunc(p.stepCount))
            : undefined;
        const successCount =
          typeof p.successCount === "number" && Number.isFinite(p.successCount)
            ? Math.max(0, Math.trunc(p.successCount))
            : undefined;
        const errorCount =
          typeof p.errorCount === "number" && Number.isFinite(p.errorCount)
            ? Math.max(0, Math.trunc(p.errorCount))
            : undefined;
        const highErrorRate =
          typeof p.highErrorRate === "boolean"
            ? p.highErrorRate
            : stepCount !== undefined || errorCount !== undefined
              ? isHighErrorRate(stepCount ?? 0, errorCount ?? 0)
              : undefined;
        const errorGroups = parseErrorGroupsPayload(p.errorGroups);
        const usage = parseSubagentUsagePayload(p.usage);
        const errorMessage =
          typeof p.errorMessage === "string" && p.errorMessage.trim()
            ? p.errorMessage.trim()
            : undefined;

        turn.subagents = turn.subagents ?? [];
        const existing = turn.subagents.find((s) => s.subagentId === subagentId);
        if (existing) {
          existing.status = mappedStatus;
          existing.finishedAt = completedAt;
          existing.completedAt = completedAt;
          mergeLaneFields(existing, {
            turnIndex: turn.turnIndex,
            role: typeof p.role === "string" && p.role.trim() ? p.role.trim() : undefined,
            agentType,
            model,
            parentCallId,
            startedAt,
            completedAt,
            durationMs,
            stepCount,
            successCount,
            errorCount,
            highErrorRate,
            errorGroups,
            summaryPreview,
            finalReport,
            usage,
            errorMessage,
          });
        } else {
          turn.subagents.push({
            subagentId,
            turnIndex: turn.turnIndex,
            role:
              typeof p.role === "string" && p.role.trim()
                ? p.role.trim()
                : formatFallbackSubagentRole(subagentId),
            ...(agentType ? { agentType } : {}),
            ...(model ? { model } : {}),
            ...(parentCallId ? { parentCallId } : {}),
            status: mappedStatus,
            startedAt,
            finishedAt: completedAt,
            completedAt,
            ...(durationMs !== undefined ? { durationMs } : {}),
            ...(stepCount !== undefined ? { stepCount } : {}),
            ...(successCount !== undefined ? { successCount } : {}),
            ...(errorCount !== undefined ? { errorCount } : {}),
            ...(highErrorRate !== undefined ? { highErrorRate } : {}),
            ...(errorGroups ? { errorGroups } : {}),
            ...(summaryPreview ? { summaryPreview } : {}),
            ...(finalReport ? { finalReport } : {}),
            ...(usage ? { usage } : {}),
            ...(errorMessage ? { errorMessage } : {}),
            tools: [],
          });
        }
        for (const step of turn.tools) {
          if (step.subagentId === subagentId || (parentCallId && step.callId === parentCallId)) {
            step.subagentStatus = mappedStatus;
            step.subagentFinishedAt = completedAt;
            if (summaryPreview) step.subagentSummaryPreview = summaryPreview;
          }
        }
        break;
      }
      case "tool_call": {
        const callId = String(p.callId ?? evt.eventId);
        const name = String(p.name ?? "tool");
        const desc = describeToolCall(
          name,
          p.input,
          typeof p.toolCategory === "string" ? p.toolCategory : undefined,
        );
        const parsedPrefix = parseSubagentCallIdPrefix(callId);
        const isSubagentTool = Boolean(p.isSubagentTool === true || parsedPrefix);
        const subagentId =
          (typeof p.subagentId === "string" && p.subagentId.trim() ? p.subagentId.trim() : undefined) ??
          parsedPrefix?.subagentId;
        const knownLane = subagentId
          ? (turn.subagents ?? []).find((s) => s.subagentId === subagentId)
          : undefined;
        const subagentRole =
          (typeof p.subagentRole === "string" && p.subagentRole.trim()
            ? p.subagentRole.trim()
            : undefined) ?? knownLane?.role;
        const subagentPromptPreview =
          (typeof p.subagentPromptPreview === "string" && p.subagentPromptPreview.trim()
            ? p.subagentPromptPreview.trim()
            : undefined) ?? knownLane?.promptPreview;
        const explicitDelegatedId =
          !isSubagentTool &&
          typeof p.delegatedSessionId === "string" &&
          p.delegatedSessionId.trim() &&
          p.delegatedSessionId.trim() !== evt.sessionId
            ? p.delegatedSessionId.trim()
            : undefined;
        const step: ToolExecutionStep = {
          id: evt.eventId,
          callId,
          name,
          label: desc.label,
          detail: desc.detail,
          category: desc.category,
          input: p.input,
          status: "running",
          createdAt: evt.createdAt,
          ...(explicitDelegatedId ? { delegatedSessionId: explicitDelegatedId } : {}),
          ...(isSubagentTool ? { isSubagentTool: true } : {}),
          ...(subagentId ? { subagentId } : {}),
          ...(subagentRole ? { subagentRole } : {}),
          ...(subagentPromptPreview ? { subagentPromptPreview } : {}),
          ...(knownLane ? { subagentStatus: knownLane.status, subagentStartedAt: knownLane.startedAt } : {}),
        };
        turn.tools.push(step);
        toolsByCallId.set(callId, step);
        break;
      }
      case "tool_result": {
        const callId = String(p.callId ?? "");
        const existing = callId ? toolsByCallId.get(callId) : undefined;
        const output = typeof p.output === "string" ? p.output : JSON.stringify(p.output ?? "");
        const isError = Boolean(p.isError);
        const durationMs = typeof p.durationMs === "number" ? p.durationMs : undefined;
        const parsedPrefix = parseSubagentCallIdPrefix(callId);
        const isSubagentTool = Boolean(p.isSubagentTool === true || parsedPrefix || existing?.isSubagentTool);
        const subagentId =
          (typeof p.subagentId === "string" && p.subagentId.trim() ? p.subagentId.trim() : undefined) ??
          existing?.subagentId ??
          parsedPrefix?.subagentId;
        const subagentRole =
          (typeof p.subagentRole === "string" && p.subagentRole.trim()
            ? p.subagentRole.trim()
            : undefined) ?? existing?.subagentRole;
        if (existing) {
          existing.output = output;
          existing.isError = isError;
          existing.durationMs = durationMs;
          existing.status = isError ? "error" : "done";
          if (isSubagentTool) existing.isSubagentTool = true;
          if (subagentId) existing.subagentId = subagentId;
          if (subagentRole) existing.subagentRole = subagentRole;
          const explicitDelegated =
            !isSubagentTool &&
            typeof p.delegatedSessionId === "string" &&
            p.delegatedSessionId.trim() &&
            p.delegatedSessionId.trim() !== evt.sessionId
              ? p.delegatedSessionId.trim()
              : undefined;
          if (explicitDelegated) {
            existing.delegatedSessionId = explicitDelegated;
          } else if (
            !isSubagentTool &&
            existing.category === "delegate" &&
            GENUINE_BOT_DELEGATION_TOOL_RE.test(existing.name.trim())
          ) {
            const m = /\b(sess_[a-zA-Z0-9]+)\b/.exec(output);
            if (m && m[1] !== evt.sessionId) {
              existing.delegatedSessionId = m[1];
            }
          }
        } else {
          const orphanName =
            typeof p.name === "string" && p.name.trim()
              ? p.name.trim()
              : typeof p.toolName === "string" && p.toolName.trim()
                ? p.toolName.trim()
                : "";
          const orphanDesc = orphanName
            ? describeToolCall(
                orphanName,
                p.input,
                typeof p.toolCategory === "string" ? p.toolCategory : undefined,
              )
            : null;
          turn.tools.push({
            id: evt.eventId,
            callId: callId || evt.eventId,
            name: orphanName || "tool_result",
            label: orphanDesc?.label ?? "工具返回",
            detail: orphanDesc?.detail || output.slice(0, 80),
            category: orphanDesc?.category ?? "other",
            input: p.input,
            output,
            isError,
            durationMs,
            status: isError ? "error" : "done",
            createdAt: evt.createdAt,
            ...(isSubagentTool ? { isSubagentTool: true } : {}),
            ...(subagentId ? { subagentId } : {}),
            ...(subagentRole ? { subagentRole } : {}),
          });
        }
        break;
      }
      case "approval_req": {
        const approvalId = String(p.approvalId ?? "");
        if (!approvalId) break;
        turn.approvals.push({
          approvalId,
          toolName: String(p.toolName ?? "execute"),
          summary: String(p.summary ?? ""),
          ...(typeof p.commandPreview === "string" ? { commandPreview: p.commandPreview } : {}),
          ...(typeof p.matchedRule === "string" && p.matchedRule.trim() ? { matchedRule: p.matchedRule.trim() } : {}),
          ...(typeof p.matchedSnippet === "string" && p.matchedSnippet.trim()
            ? { matchedSnippet: p.matchedSnippet.trim() }
            : {}),
          ...(typeof p.denyAllowSession === "boolean"
            ? { denyAllowSession: p.denyAllowSession }
            : {}),
          ...(p.riskTier === "hard_l2" || p.riskTier === "soft_l2"
            ? { riskTier: p.riskTier }
            : {}),
          ...(typeof p.grantScopeHint === "string" && p.grantScopeHint.trim()
            ? { grantScopeHint: p.grantScopeHint.trim() }
            : {}),
          level: String(p.level ?? "L2"),
          resolvedDecision: resolvedApprovals.get(approvalId),
          createdAt: evt.createdAt,
        });
        break;
      }
      case "browser_takeover_req": {
        const takeoverId = String(p.takeoverId ?? p.id ?? "");
        if (!takeoverId) break;
        const resolved = resolvedTakeovers.get(takeoverId);
        const origin: BrowserTakeoverOrigin | undefined =
          p.origin === "bot_request" || p.origin === "human_interrupt" ? p.origin : undefined;
        const initialStatus = normalizeTakeoverStatus(
          p.status,
          origin === "human_interrupt" ? "in_progress" : "waiting_human",
        );
        const handoffKind: BrowserTakeoverHandoffKind | undefined =
          p.handoffKind === "canvas_stream" || p.handoffKind === "native_window"
            ? p.handoffKind
            : undefined;
        const launchMode: BrowserLaunchMode | undefined =
          p.launchMode === "headless" || p.launchMode === "headed" || p.launchMode === "attach"
            ? p.launchMode
            : undefined;
        const autoResumeOnClear =
          typeof p.autoResumeOnClear === "boolean" ? p.autoResumeOnClear : undefined;
        const item: TurnTakeoverItem = {
          takeoverId,
          nodeId: String(p.nodeId ?? ""),
          profileId: String(p.profileId ?? ""),
          ...(typeof p.leaseId === "string" && p.leaseId.trim() ? { leaseId: p.leaseId.trim() } : {}),
          ...(typeof p.tabLabel === "string" && p.tabLabel.trim() ? { tabLabel: p.tabLabel.trim() } : {}),
          ...(origin ? { origin } : {}),
          status: resolved?.status ?? initialStatus,
          reason: String(p.reason ?? "需要你接管浏览器完成登录或验证"),
          ...(typeof p.hintUrl === "string" && p.hintUrl.trim() ? { hintUrl: p.hintUrl.trim() } : {}),
          ...(typeof p.checkUrl === "string" && p.checkUrl.trim() ? { checkUrl: p.checkUrl.trim() } : {}),
          ...(typeof p.loginUrlPattern === "string" && p.loginUrlPattern.trim()
            ? { loginUrlPattern: p.loginUrlPattern.trim() }
            : {}),
          ...(typeof p.screenshotArtifactId === "string" && p.screenshotArtifactId.trim()
            ? { screenshotArtifactId: p.screenshotArtifactId.trim() }
            : {}),
          ...(typeof p.screenshotUrl === "string" && p.screenshotUrl.trim()
            ? { screenshotUrl: p.screenshotUrl.trim() }
            : {}),
          ...(handoffKind ? { handoffKind } : {}),
          ...(launchMode ? { launchMode } : {}),
          ...(autoResumeOnClear !== undefined ? { autoResumeOnClear } : {}),
          ...(resolved?.resolvedBy ? { resolvedBy: resolved.resolvedBy } : {}),
          ...(resolved?.resolvedUrl ? { resolvedUrl: resolved.resolvedUrl } : {}),
          ...(resolved?.ssoStatus ? { ssoStatus: resolved.ssoStatus } : {}),
          ...(resolved?.resolutionNote ? { resolutionNote: resolved.resolutionNote } : {}),
          createdAt: evt.createdAt,
          ...(resolved?.resolvedAt ? { resolvedAt: resolved.resolvedAt } : {}),
        };
        const existingIdx = turn.takeovers.findIndex((t) => t.takeoverId === takeoverId);
        if (existingIdx >= 0) {
          turn.takeovers[existingIdx] = item;
        } else {
          turn.takeovers.push(item);
        }
        break;
      }
      case "decision_requested": {
        const decisionId = String(p.decisionId ?? p.id ?? "");
        if (!decisionId) break;
        const resolved = resolvedDecisions.get(decisionId);
        const rawOptions = Array.isArray(p.options) ? p.options : [];
        const options: DecisionOption[] = rawOptions
          .filter((o): o is Record<string, unknown> => Boolean(o && typeof o === "object"))
          .map((o, idx) => {
            const rawBundle = Array.isArray(o.grantBundle) ? o.grantBundle : [];
            const grantBundle = rawBundle
              .filter((g): g is Record<string, unknown> => Boolean(g && typeof g === "object"))
              .map((g) => {
                const matchedRule = typeof g.matchedRule === "string" ? g.matchedRule.trim() : "";
                if (!matchedRule) return null;
                return {
                  matchedRule,
                  ...(typeof g.targetScope === "string" && g.targetScope.trim()
                    ? { targetScope: g.targetScope.trim() }
                    : { targetScope: "*" }),
                  ...(typeof g.ttlMs === "number" && Number.isFinite(g.ttlMs)
                    ? { ttlMs: Math.trunc(g.ttlMs) }
                    : { ttlMs: 86_400_000 }),
                  ...(typeof g.label === "string" && g.label.trim() ? { label: g.label.trim() } : {}),
                };
              })
              .filter((g): g is NonNullable<typeof g> => g !== null);
            return {
              id: typeof o.id === "string" && o.id.trim() ? o.id.trim() : `opt_${idx + 1}`,
              label: typeof o.label === "string" ? o.label : `Option ${idx + 1}`,
              ...(typeof o.description === "string" && o.description.trim()
                ? { description: o.description.trim() }
                : {}),
              ...(o.recommended === true ? { recommended: true } : {}),
              ...(grantBundle.length > 0 ? { grantBundle } : {}),
            };
          });
        const item: TurnDecisionItem = {
          decisionId,
          title: String(p.title ?? "需要你做决策"),
          ...(typeof p.contextMd === "string" && p.contextMd.trim()
            ? { contextMd: p.contextMd.trim() }
            : {}),
          question: String(p.question ?? ""),
          options,
          multiSelect: Boolean(p.multiSelect),
          allowCustomText: p.allowCustomText !== false,
          status: resolved?.status ?? "pending",
          ...(resolved?.selectedOptionIds ? { selectedOptionIds: resolved.selectedOptionIds } : {}),
          ...(resolved?.selectedLabels ? { selectedLabels: resolved.selectedLabels } : {}),
          ...(resolved?.customText ? { customText: resolved.customText } : {}),
          ...(resolved?.answeredBy ? { answeredBy: resolved.answeredBy } : {}),
          ...(resolved?.reason ? { reason: resolved.reason } : {}),
          createdAt: evt.createdAt,
          ...(resolved?.answeredAt ? { answeredAt: resolved.answeredAt } : {}),
        };
        const existingIdx = turn.decisions.findIndex((d) => d.decisionId === decisionId);
        if (existingIdx >= 0) {
          turn.decisions[existingIdx] = item;
        } else {
          turn.decisions.push(item);
        }
        break;
      }
      case "assistant_narration":
      case "assistant_segment":
      case "assistant_phase":
      case "narration":
      case "text_segment": {
        const segText = String(p.text ?? p.content ?? p.markdown ?? p.delta ?? "").trim();
        if (!segText) break;
        const phaseLabel =
          typeof p.phaseLabel === "string" && p.phaseLabel.trim()
            ? p.phaseLabel.trim()
            : typeof p.label === "string" && p.label.trim()
              ? p.label.trim()
              : undefined;
        turn.narrationSegments = turn.narrationSegments ?? [];
        turn.narrationSegments.push({
          id: evt.eventId,
          seq: typeof p.seq === "number" && Number.isFinite(p.seq) ? p.seq : evt.seq,
          text: segText,
          createdAt: typeof p.timestamp === "number" && Number.isFinite(p.timestamp) ? p.timestamp : evt.createdAt,
          ...(phaseLabel ? { phaseLabel } : {}),
        });
        break;
      }
      case "assistant_final": {
        const rawArtifacts = Array.isArray(p.artifacts)
          ? (p.artifacts as UploadedArtifactRef[])
          : undefined;
        if (Array.isArray(p.segments) && (!turn.narrationSegments || turn.narrationSegments.length === 0)) {
          const rawSegments: unknown[] = p.segments;
          const parsedSegments: TurnNarrationSegment[] = [];
          rawSegments.forEach((rawSeg, idx) => {
            if (!rawSeg || typeof rawSeg !== "object") return;
            const s = rawSeg as Record<string, unknown>;
            const segText = String(s.text ?? s.content ?? "").trim();
            if (!segText) return;
            const segLabel =
              typeof s.phaseLabel === "string" && s.phaseLabel.trim()
                ? s.phaseLabel.trim()
                : typeof s.label === "string" && s.label.trim()
                  ? s.label.trim()
                  : undefined;
            parsedSegments.push({
              id: typeof s.id === "string" && s.id.trim() ? s.id.trim() : `${evt.eventId}_seg_${idx}`,
              seq: typeof s.seq === "number" && Number.isFinite(s.seq) ? s.seq : evt.seq - rawSegments.length + idx,
              text: segText,
              createdAt:
                typeof s.createdAt === "number" && Number.isFinite(s.createdAt)
                  ? s.createdAt
                  : typeof s.timestamp === "number" && Number.isFinite(s.timestamp)
                    ? s.timestamp
                    : evt.createdAt,
              ...(segLabel ? { phaseLabel: segLabel } : {}),
            });
          });
          if (parsedSegments.length >= 2 || (parsedSegments.length === 1 && turn.tools.length > 0)) {
            turn.narrationSegments = parsedSegments;
          }
        }
        const parsedPolicyRejections: TurnPolicyRejectionItem[] = [];
        if (Array.isArray(p.policyRejections)) {
          for (const rawItem of p.policyRejections) {
            if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) continue;
            const rec = rawItem as Record<string, unknown>;
            const reason = typeof rec.reason === "string" ? rec.reason.trim() : "";
            if (!reason) continue;
            const toolName =
              typeof rec.toolName === "string" && rec.toolName.trim()
                ? rec.toolName.trim()
                : undefined;
            const summary =
              typeof rec.summary === "string" && rec.summary.trim()
                ? rec.summary.trim()
                : undefined;
            const matchedPath =
              typeof rec.matchedPath === "string" && rec.matchedPath.trim()
                ? rec.matchedPath.trim()
                : undefined;
            const timestamp =
              typeof rec.timestamp === "number" && Number.isFinite(rec.timestamp)
                ? rec.timestamp
                : undefined;
            parsedPolicyRejections.push({
              reason,
              ...(toolName ? { toolName } : {}),
              ...(summary ? { summary } : {}),
              ...(matchedPath ? { matchedPath } : {}),
              ...(timestamp !== undefined ? { timestamp } : {}),
            });
            if (parsedPolicyRejections.length >= 10) break;
          }
        }
        const stopReason =
          typeof p.stopReason === "string" && p.stopReason.trim()
            ? p.stopReason.trim()
            : undefined;
        turn.assistantFinal = {
          eventId: evt.eventId,
          seq: evt.seq,
          finalText: String(p.finalText ?? ""),
          ...(rawArtifacts && rawArtifacts.length > 0 ? { artifacts: rawArtifacts } : {}),
          ...(parsedPolicyRejections.length > 0
            ? { policyRejections: parsedPolicyRejections }
            : {}),
          ...(stopReason ? { stopReason } : {}),
          createdAt: evt.createdAt,
        };
        if (typeof p.thinkingText === "string" && p.thinkingText.trim()) {
          turn.thinkingText = p.thinkingText;
        }
        if (typeof p.thinkingDurationMs === "number") {
          turn.thinkingDurationMs = p.thinkingDurationMs;
        }
        for (const step of turn.tools) {
          if (step.status === "running") step.status = "done";
          if (step.subagentStatus === "running") step.subagentStatus = "done";
        }
        for (const lane of turn.subagents ?? []) {
          if (lane.status === "running") {
            lane.status = "done";
            lane.finishedAt = evt.createdAt;
          }
        }
        // Any remaining queued steers on a turn that completed with assistant_final were drained
        for (const st of turn.steers) {
          if (st.status === "queued") {
            st.status = "consumed";
            st.consumedAt = evt.createdAt;
          }
        }
        break;
      }
      case "checkpoint": {
        turn.checkpoint = {
          turnIndex: typeof p.turnIndex === "number" ? p.turnIndex : evt.turnIndex,
          refName: String(p.refName ?? ""),
          commitOid: String(p.commitOid ?? ""),
          ...(typeof p.prevRefName === "string" ? { prevRefName: p.prevRefName } : {}),
          ...(typeof p.filesChanged === "number" ? { filesChanged: p.filesChanged } : {}),
          ...(typeof p.additions === "number" ? { additions: p.additions } : {}),
          ...(typeof p.deletions === "number" ? { deletions: p.deletions } : {}),
          ...(typeof p.skippedUnchanged === "boolean" ? { skippedUnchanged: p.skippedUnchanged } : {}),
        };
        break;
      }
      case "usage": {
        turn.usage = {
          inputTokens: Number(p.inputTokens ?? 0),
          cachedTokens: Number(p.cachedTokens ?? 0),
          outputTokens: Number(p.outputTokens ?? 0),
          ...(typeof p.peakContextTokens === "number" && Number.isFinite(p.peakContextTokens)
            ? { peakContextTokens: p.peakContextTokens }
            : {}),
          ...(typeof p.generationMs === "number" && Number.isFinite(p.generationMs) && p.generationMs >= 0
            ? { generationMs: Math.trunc(p.generationMs) }
            : {}),
          ...(typeof p.ttftMs === "number" && Number.isFinite(p.ttftMs) && p.ttftMs >= 0
            ? { ttftMs: Math.trunc(p.ttftMs) }
            : {}),
        };
        break;
      }
      case "provider_failover": {
        const mode: ProviderFailoverMode =
          p.mode === "same_turn_retry" ? "same_turn_retry" : "next_turn_handoff";
        turn.failovers.push({
          eventId: evt.eventId,
          fromProvider: String(p.fromProvider ?? ""),
          fromModel: String(p.fromModel ?? ""),
          toProvider: String(p.toProvider ?? ""),
          toModel: String(p.toModel ?? ""),
          ...(typeof p.toEffort === "string" ? { toEffort: p.toEffort } : {}),
          errorClass: (typeof p.errorClass === "string" ? p.errorClass : "unknown") as FailoverErrorClass,
          reason: String(p.reason ?? ""),
          mode,
          mutatingToolCalls:
            typeof p.mutatingToolCalls === "number" && Number.isFinite(p.mutatingToolCalls)
              ? Math.max(0, Math.trunc(p.mutatingToolCalls))
              : 0,
          attempt:
            typeof p.attempt === "number" && Number.isFinite(p.attempt)
              ? Math.max(1, Math.trunc(p.attempt))
              : 1,
          maxAttempts:
            typeof p.maxAttempts === "number" && Number.isFinite(p.maxAttempts)
              ? Math.max(0, Math.trunc(p.maxAttempts))
              : 2,
          createdAt: typeof p.timestamp === "number" ? p.timestamp : evt.createdAt,
        });
        break;
      }
      case "acp_extension": {
        const rawKind = String(p.kind ?? "vendor_ext");
        const kind: AcpExtensionKind =
          rawKind === "compaction_update" ||
          rawKind === "quota_status" ||
          rawKind === "auth_status"
            ? rawKind
            : "vendor_ext";
        const rawAuth = typeof p.authState === "string" ? p.authState : undefined;
        const authState: AcpAuthStatusState | undefined =
          rawAuth === "valid" ||
          rawAuth === "expiring" ||
          rawAuth === "expired" ||
          rawAuth === "reauth_required" ||
          rawAuth === "unknown"
            ? rawAuth
            : undefined;
        turn.acpExtensions.push({
          eventId: evt.eventId,
          kind,
          method: String(p.method ?? rawKind),
          ...(typeof p.provider === "string" ? { provider: p.provider } : {}),
          ...(typeof p.status === "string" ? { status: p.status } : {}),
          ...(typeof p.summary === "string" ? { summary: p.summary } : {}),
          ...(typeof p.compactionId === "string" ? { compactionId: p.compactionId } : {}),
          ...(typeof p.tokensBefore === "number" ? { tokensBefore: p.tokensBefore } : {}),
          ...(typeof p.tokensAfter === "number" ? { tokensAfter: p.tokensAfter } : {}),
          ...(typeof p.quotaRemaining === "number" ? { quotaRemaining: p.quotaRemaining } : {}),
          ...(typeof p.quotaLimit === "number" ? { quotaLimit: p.quotaLimit } : {}),
          ...(typeof p.quotaResetAt === "string" || typeof p.quotaResetAt === "number"
            ? { quotaResetAt: p.quotaResetAt }
            : {}),
          ...(typeof p.quotaExhausted === "boolean" ? { quotaExhausted: p.quotaExhausted } : {}),
          ...(authState ? { authState } : {}),
          ...(p.data !== undefined ? { data: p.data } : {}),
          ...(p.truncated === true ? { truncated: true } : {}),
          createdAt: typeof p.timestamp === "number" ? p.timestamp : evt.createdAt,
        });
        break;
      }
      case "wakeup_cancelled": {
        const wakeupId = typeof p.wakeupId === "string" ? p.wakeupId.trim() : "";
        if (!wakeupId) break;
        const wakeupName =
          typeof p.wakeupName === "string" && p.wakeupName.trim()
            ? p.wakeupName.trim()
            : wakeupId;
        const cancelledAt =
          typeof p.cancelledAt === "number" && Number.isFinite(p.cancelledAt) && p.cancelledAt > 0
            ? Math.trunc(p.cancelledAt)
            : evt.createdAt;
        const cancelledBySessionId =
          typeof p.cancelledBySessionId === "string" && p.cancelledBySessionId.trim()
            ? p.cancelledBySessionId.trim()
            : null;
        const cancelledBySessionTitle =
          typeof p.cancelledBySessionTitle === "string" && p.cancelledBySessionTitle.trim()
            ? p.cancelledBySessionTitle.trim()
            : null;
        const reason =
          typeof p.reason === "string" && p.reason.trim()
            ? p.reason.trim()
            : null;
        turn.wakeupNotices = turn.wakeupNotices ?? [];
        turn.wakeupNotices.push({
          eventId: evt.eventId,
          wakeupId,
          wakeupName,
          cancelledAt,
          cancelledBySessionId,
          cancelledBySessionTitle,
          reason,
        });
        break;
      }
      case "error": {
        const partialText =
          typeof p.partialText === "string" && p.partialText.trim().length > 0
            ? p.partialText
            : undefined;
        turn.error = {
          eventId: evt.eventId,
          code: String(p.code ?? "ERROR"),
          message: String(p.message ?? "执行失败"),
          ...(partialText !== undefined ? { partialText } : {}),
        };
        settleTurnAsFailed(turn);
        break;
      }
      default:
        break;
    }
  }

  // Merge backend `subagentSummaries` (from `/events` response) into each turn cleanly without duplicates,
  // while preserving newer live `subagent_progress` / `subagent_done` fields already folded from `events`.
  if (subagentSummaries && subagentSummaries.length > 0) {
    for (const summary of subagentSummaries) {
      if (!summary?.subagentId?.trim()) continue;
      const turn = getTurn(summary.turnIndex);
      turn.subagents = turn.subagents ?? [];
      const converted = subagentSummaryToLane(summary);
      const existing = turn.subagents.find((s) => s.subagentId === converted.subagentId);
      if (existing) {
        const liveStepAhead =
          existing.stepCount !== undefined &&
          converted.stepCount !== undefined &&
          existing.stepCount > converted.stepCount;
        mergeLaneFields(existing, {
          ...converted,
          ...(liveStepAhead && existing.currentAction ? { currentAction: existing.currentAction } : {}),
          ...(liveStepAhead && existing.thinkingPreview
            ? { thinkingPreview: existing.thinkingPreview }
            : {}),
        });
      } else {
        turn.subagents.push(converted);
      }
    }
    for (const turn of turns.values()) {
      if (turn.subagents && turn.subagents.length > 1) {
        turn.subagents.sort((a, b) => {
          const sa = a.startedAt > 0 ? a.startedAt : Number.MAX_SAFE_INTEGER;
          const sb = b.startedAt > 0 ? b.startedAt : Number.MAX_SAFE_INTEGER;
          return sa - sb;
        });
      }
    }
  }

  const ordered = [...turns.values()]
    .filter(isTurnNonEmpty)
    .sort((a, b) => a.turnIndex - b.turnIndex);

  // Attach child delegation sessions to matching turns (either by tool output sessionId or creation timestamp)
  if (childSessions.length > 0 && ordered.length > 0) {
    const attached = new Set<string>();
    for (const turn of ordered) {
      for (const tool of turn.tools) {
        if (tool.delegatedSessionId) {
          const child = childSessions.find((c) => c.id === tool.delegatedSessionId);
          if (child && !attached.has(child.id)) {
            turn.delegations.push(child);
            attached.add(child.id);
          }
        }
      }
    }
    for (const child of childSessions) {
      if (attached.has(child.id)) continue;
      const hostTurn =
        [...ordered]
          .reverse()
          .find((t) => (t.userEvent?.createdAt ?? 0) <= child.createdAt) ?? ordered[ordered.length - 1]!;
      hostTurn.delegations.push(child);
      attached.add(child.id);
    }
  }

  return ordered;
}

function shallowEqualRecord(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (!a || !b || typeof a !== "object" || typeof b !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (!shallowEqualRecord(a[i], b[i])) return false;
    }
    return true;
  }
  const recA = a as Record<string, unknown>;
  const recB = b as Record<string, unknown>;
  const keysA = Object.keys(recA);
  const keysB = Object.keys(recB);
  if (keysA.length !== keysB.length) return false;
  for (let i = 0; i < keysA.length; i++) {
    const k = keysA[i]!;
    if (!(k in recB)) return false;
    if (!shallowEqualRecord(recA[k], recB[k])) return false;
  }
  return true;
}

function areArraysStructurallyEqual<T>(
  a: readonly T[] | undefined,
  b: readonly T[] | undefined,
  itemEqual: (x: T, y: T) => boolean = shallowEqualRecord,
): boolean {
  if (a === b) return true;
  const lenA = a?.length ?? 0;
  const lenB = b?.length ?? 0;
  if (lenA !== lenB) return false;
  if (lenA === 0) return true;
  for (let i = 0; i < lenA; i++) {
    if (!itemEqual(a![i]!, b![i]!)) return false;
  }
  return true;
}

/**
 * Fast allocation-free structural equality check for two `ConversationTurn` values
 * (no `JSON.stringify`). Used to preserve object identity across unchanged historical turns
 * whenever tail events arrive during live streaming.
 */
export function areConversationTurnsEqual(
  a: ConversationTurn,
  b: ConversationTurn,
): boolean {
  if (a === b) return true;
  if (
    a.turnIndex !== b.turnIndex ||
    a.generation !== b.generation ||
    a.thinkingText !== b.thinkingText ||
    a.thinkingDurationMs !== b.thinkingDurationMs ||
    a.cancelled !== b.cancelled
  ) {
    return false;
  }
  if (!shallowEqualRecord(a.userEvent, b.userEvent)) return false;
  if (!shallowEqualRecord(a.assistantFinal, b.assistantFinal)) return false;
  if (!shallowEqualRecord(a.error, b.error)) return false;
  if (!shallowEqualRecord(a.usage, b.usage)) return false;
  if (!shallowEqualRecord(a.checkpoint, b.checkpoint)) return false;
  if (
    !areArraysStructurallyEqual(a.childReports, b.childReports) ||
    !areArraysStructurallyEqual(a.steers, b.steers) ||
    !areArraysStructurallyEqual(a.tools, b.tools) ||
    !areArraysStructurallyEqual(a.narrationSegments, b.narrationSegments) ||
    !areArraysStructurallyEqual(a.subagents, b.subagents) ||
    !areArraysStructurallyEqual(a.failovers, b.failovers) ||
    !areArraysStructurallyEqual(a.acpExtensions, b.acpExtensions) ||
    !areArraysStructurallyEqual(a.approvals, b.approvals) ||
    !areArraysStructurallyEqual(a.takeovers, b.takeovers) ||
    !areArraysStructurallyEqual(a.decisions, b.decisions) ||
    !areArraysStructurallyEqual(a.delegations, b.delegations) ||
    !areArraysStructurallyEqual(a.wakeupNotices, b.wakeupNotices)
  ) {
    return false;
  }
  return true;
}

/**
 * Reuses object references from `prevTurns` for every unchanged historical turn so
 * `React.memo(ConversationTurnBlock)` skips re-rendering all historical turns on tail updates.
 * Returns `prevTurns` itself when the entire array is structurally identical.
 */
export function reuseUnchangedHistoricalTurns(
  prevTurns: readonly ConversationTurn[],
  nextTurns: ConversationTurn[],
): ConversationTurn[] {
  if (prevTurns.length === 0 || nextTurns.length === 0) {
    return nextTurns;
  }
  const prevByKey = new Map<number, ConversationTurn>();
  for (let i = 0; i < prevTurns.length; i++) {
    const t = prevTurns[i]!;
    prevByKey.set(t.turnIndex, t);
  }
  let allSame = prevTurns.length === nextTurns.length;
  let result: ConversationTurn[] | null = null;
  for (let i = 0; i < nextTurns.length; i++) {
    const nextTurn = nextTurns[i]!;
    const prevTurn = prevByKey.get(nextTurn.turnIndex);
    if (prevTurn && areConversationTurnsEqual(prevTurn, nextTurn)) {
      if (!result) result = nextTurns.slice();
      result[i] = prevTurn;
      if (allSame && prevTurns[i] !== prevTurn) {
        allSame = false;
      }
    } else {
      allSame = false;
    }
  }
  if (allSame) {
    return prevTurns as ConversationTurn[];
  }
  return result ?? nextTurns;
}

export interface PhaseTimeAnchor {
  clockTime: string;
  relativeOffset: string;
  combined: string;
}

function formatClockHMS(ts?: number): string {
  if (!ts || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts);
  const hh = String(d.getHours()).padStart(2, "0");
  const mm = String(d.getMinutes()).padStart(2, "0");
  const ss = String(d.getSeconds()).padStart(2, "0");
  return `${hh}:${mm}:${ss}`;
}

/**
 * Formats a concise chronological time anchor (`+12s · 14:23:12`) for phased narration
 * and tool-burst resume separators inside long multi-step turns.
 */
export function formatPhaseTimeAnchor(
  createdAt?: number,
  turnStartAt?: number,
): PhaseTimeAnchor {
  const clockTime = formatClockHMS(createdAt);
  let relativeOffset = "";
  if (
    typeof createdAt === "number" &&
    Number.isFinite(createdAt) &&
    createdAt > 0 &&
    typeof turnStartAt === "number" &&
    Number.isFinite(turnStartAt) &&
    turnStartAt > 0 &&
    createdAt >= turnStartAt
  ) {
    const deltaMs = createdAt - turnStartAt;
    if (deltaMs >= 1000) {
      relativeOffset = `+${formatDurationHuman(deltaMs)}`;
    } else if (deltaMs > 0) {
      relativeOffset = `+${Math.round(deltaMs)}ms`;
    } else {
      relativeOffset = "+0s";
    }
  }
  const combined =
    relativeOffset && clockTime
      ? `${relativeOffset} · ${clockTime}`
      : relativeOffset || clockTime;
  return { clockTime, relativeOffset, combined };
}

export type PhasedTurnBlock =
  | {
      kind: "tools";
      key: string;
      tools: ToolExecutionStep[];
      burstIndex: number;
      startedAt?: number;
      endedAt?: number;
    }
  | {
      kind: "narration";
      key: string;
      segment: TurnNarrationSegment;
      phaseIndex: number;
      anchor: PhaseTimeAnchor;
      precededByTools: boolean;
    }
  | { kind: "approval"; key: string; approval: TurnApprovalItem }
  | { kind: "takeover"; key: string; takeover: TurnTakeoverItem }
  | { kind: "decision"; key: string; decision: TurnDecisionItem };

export interface PhasedTurnTimeline {
  blocks: PhasedTurnBlock[];
  narrationCount: number;
  toolBurstCount: number;
  shouldShowFinalPhaseAnchor: boolean;
  finalPhaseAnchor: PhaseTimeAnchor | null;
}

export interface BuildPhasedChronologicalBlocksOptions {
  /** True when the turn is actively streaming non-empty live assistant text before `assistantFinal` lands. */
  isStreamingLiveText?: boolean;
  /** Elapsed turn duration (ms) while streaming, preserving parity with the settled `>= 5_000ms` threshold. */
  streamingElapsedMs?: number;
}

/**
 * Interleaves tool execution batches, phased narration segments, L2 approval cards,
 * browser takeover cards, and decision cards in strict chronological `seq` order while
 * preserving exact relative order of existing tool/approval/takeover/decision cards.
 */
export function buildPhasedChronologicalBlocks(
  turn: ConversationTurn,
  turnEvents: readonly DurableEventRecord[],
  opts?: BuildPhasedChronologicalBlocksOptions,
): PhasedTurnTimeline {
  const narrations = turn.narrationSegments ?? [];
  const takeovers = turn.takeovers ?? [];
  const decisions = turn.decisions ?? [];
  const turnStartAt =
    turn.userEvent?.createdAt ??
    turnEvents[0]?.createdAt ??
    turn.tools[0]?.createdAt ??
    narrations[0]?.createdAt;

  if (
    turn.tools.length === 0 &&
    narrations.length === 0 &&
    turn.approvals.length === 0 &&
    takeovers.length === 0 &&
    decisions.length === 0
  ) {
    return {
      blocks: [],
      narrationCount: 0,
      toolBurstCount: 0,
      shouldShowFinalPhaseAnchor: false,
      finalPhaseAnchor: null,
    };
  }

  const seqByEventId = new Map<string, number>();
  const seqByApprovalId = new Map<string, number>();
  const seqByTakeoverId = new Map<string, number>();
  const seqByDecisionId = new Map<string, number>();
  for (const evt of turnEvents) {
    seqByEventId.set(evt.eventId, evt.seq);
    if (evt.kind === "approval_req") {
      const aid = String(evt.payload?.approvalId ?? "");
      if (aid && !seqByApprovalId.has(aid)) seqByApprovalId.set(aid, evt.seq);
    } else if (evt.kind === "browser_takeover_req") {
      const tid = String(evt.payload?.takeoverId ?? evt.payload?.id ?? "");
      if (tid && !seqByTakeoverId.has(tid)) seqByTakeoverId.set(tid, evt.seq);
    } else if (evt.kind === "decision_requested") {
      const did = String(evt.payload?.decisionId ?? evt.payload?.id ?? "");
      if (did && !seqByDecisionId.has(did)) seqByDecisionId.set(did, evt.seq);
    }
  }

  type TaggedItem =
    | { kind: "tool"; seq: number; order: number; step: ToolExecutionStep }
    | { kind: "narration"; seq: number; order: number; segment: TurnNarrationSegment }
    | { kind: "approval"; seq: number; order: number; approval: TurnApprovalItem }
    | { kind: "takeover"; seq: number; order: number; takeover: TurnTakeoverItem }
    | { kind: "decision"; seq: number; order: number; decision: TurnDecisionItem };

  const items: TaggedItem[] = [];
  turn.tools.forEach((step, idx) => {
    items.push({
      kind: "tool",
      seq: seqByEventId.get(step.id) ?? idx,
      order: idx,
      step,
    });
  });
  narrations.forEach((segment, idx) => {
    const base = turn.tools.length + idx;
    items.push({
      kind: "narration",
      seq: seqByEventId.get(segment.id) ?? segment.seq ?? base,
      order: base,
      segment,
    });
  });
  turn.approvals.forEach((approval, idx) => {
    const base = turn.tools.length + narrations.length + idx;
    items.push({
      kind: "approval",
      seq: seqByApprovalId.get(approval.approvalId) ?? base,
      order: base,
      approval,
    });
  });
  takeovers.forEach((takeover, idx) => {
    const base = turn.tools.length + narrations.length + turn.approvals.length + idx;
    items.push({
      kind: "takeover",
      seq: seqByTakeoverId.get(takeover.takeoverId) ?? base,
      order: base,
      takeover,
    });
  });
  decisions.forEach((decision, idx) => {
    const base =
      turn.tools.length + narrations.length + turn.approvals.length + takeovers.length + idx;
    items.push({
      kind: "decision",
      seq: seqByDecisionId.get(decision.decisionId) ?? base,
      order: base,
      decision,
    });
  });

  items.sort((a, b) => a.seq - b.seq || a.order - b.order);

  const blocks: PhasedTurnBlock[] = [];
  let pendingTools: ToolExecutionStep[] = [];
  let toolBurstCount = 0;
  let narrationCount = 0;

  const flushTools = () => {
    if (pendingTools.length > 0) {
      toolBurstCount += 1;
      const startedAt = pendingTools[0]?.createdAt;
      const lastStep = pendingTools[pendingTools.length - 1];
      const endedAt =
        lastStep?.createdAt !== undefined
          ? lastStep.createdAt + (lastStep.durationMs ?? 0)
          : undefined;
      blocks.push({
        kind: "tools",
        key: `tools_${turn.turnIndex}_${blocks.length}`,
        tools: pendingTools,
        burstIndex: toolBurstCount,
        ...(startedAt !== undefined ? { startedAt } : {}),
        ...(endedAt !== undefined ? { endedAt } : {}),
      });
      pendingTools = [];
    }
  };

  for (const item of items) {
    if (item.kind === "tool") {
      pendingTools.push(item.step);
    } else if (item.kind === "narration") {
      const hadToolsBefore = pendingTools.length > 0 || toolBurstCount > 0;
      flushTools();
      narrationCount += 1;
      blocks.push({
        kind: "narration",
        key: `narration_${item.segment.id}`,
        segment: item.segment,
        phaseIndex: narrationCount,
        anchor: formatPhaseTimeAnchor(item.segment.createdAt, turnStartAt),
        precededByTools: hadToolsBefore,
      });
    } else if (item.kind === "approval") {
      flushTools();
      blocks.push({
        kind: "approval",
        key: `appr_${item.approval.approvalId}`,
        approval: item.approval,
      });
    } else if (item.kind === "takeover") {
      flushTools();
      blocks.push({
        kind: "takeover",
        key: `takeover_${item.takeover.takeoverId}`,
        takeover: item.takeover,
      });
    } else {
      flushTools();
      blocks.push({
        kind: "decision",
        key: `decision_${item.decision.decisionId}`,
        decision: item.decision,
      });
    }
  }
  flushTools();

  const settledFinalText = turn.assistantFinal?.finalText.trim() ?? "";
  const settledHasArtifacts = Boolean(
    turn.assistantFinal?.artifacts && turn.assistantFinal.artifacts.length > 0,
  );
  const hasSettledBody = Boolean(
    turn.assistantFinal && (settledFinalText.length > 0 || settledHasArtifacts),
  );
  const isStreamingBody = Boolean(!turn.assistantFinal && opts?.isStreamingLiveText);

  const settledDurationMs =
    turnStartAt && turn.assistantFinal?.createdAt
      ? Math.max(0, turn.assistantFinal.createdAt - turnStartAt)
      : 0;
  let lastBlockEndedAt = 0;
  for (const b of blocks) {
    if (b.kind === "tools") {
      const t = b.endedAt ?? b.startedAt ?? 0;
      if (t > lastBlockEndedAt) lastBlockEndedAt = t;
    } else if (b.kind === "narration") {
      if (b.segment.createdAt > lastBlockEndedAt) lastBlockEndedAt = b.segment.createdAt;
    }
  }
  const blockSpanMs =
    turnStartAt && lastBlockEndedAt > turnStartAt ? lastBlockEndedAt - turnStartAt : 0;
  const effectiveElapsedMs = hasSettledBody
    ? settledDurationMs
    : isStreamingBody
      ? Math.max(0, opts?.streamingElapsedMs ?? 0, blockSpanMs)
      : 0;

  const qualifiesForFinalPhaseAnchor =
    narrationCount > 0 ||
    toolBurstCount >= 2 ||
    (blocks.length >= 2 && turn.tools.length > 0) ||
    (turn.tools.length >= 2 && effectiveElapsedMs >= 5_000);

  const shouldShowFinalPhaseAnchor = Boolean(
    (hasSettledBody || isStreamingBody) && qualifiesForFinalPhaseAnchor,
  );
  const finalPhaseAnchor =
    shouldShowFinalPhaseAnchor && hasSettledBody && turn.assistantFinal
      ? formatPhaseTimeAnchor(turn.assistantFinal.createdAt, turnStartAt)
      : null;

  return {
    blocks,
    narrationCount,
    toolBurstCount,
    shouldShowFinalPhaseAnchor,
    finalPhaseAnchor,
  };
}

export interface UnifiedDiffFile {
  fileName: string;
  oldFileName?: string;
  isRenamed?: boolean;
  isNew?: boolean;
  isDeleted?: boolean;
  isBinary?: boolean;
  fileLang: string;
  additions: number;
  deletions: number;
  lineCount?: number;
  hunks: string[];
}

const EXT_TO_LANG: Record<string, string> = {
  ts: "typescript",
  tsx: "tsx",
  ets: "typescript",
  js: "javascript",
  jsx: "jsx",
  mjs: "javascript",
  cjs: "javascript",
  rs: "rust",
  py: "python",
  go: "go",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  gradle: "groovy",
  groovy: "groovy",
  swift: "swift",
  m: "objectivec",
  mm: "objectivec",
  c: "c",
  cpp: "cpp",
  cc: "cpp",
  h: "c",
  hpp: "cpp",
  cs: "csharp",
  dart: "dart",
  rb: "ruby",
  php: "php",
  vue: "xml",
  svelte: "xml",
  css: "css",
  scss: "scss",
  less: "less",
  html: "xml",
  xml: "xml",
  svg: "xml",
  json: "json",
  yaml: "yaml",
  yml: "yaml",
  toml: "ini",
  ini: "ini",
  md: "markdown",
  sh: "bash",
  bash: "bash",
  zsh: "bash",
  ps1: "powershell",
  sql: "sql",
};

export function inferDiffLanguage(fileName: string): string {
  const base = fileName.split("/").pop() ?? fileName;
  if (base.toLowerCase() === "dockerfile") return "dockerfile";
  const dot = base.lastIndexOf(".");
  if (dot === -1) return "plaintext";
  const ext = base.slice(dot + 1).toLowerCase();
  return EXT_TO_LANG[ext] ?? "plaintext";
}

function unquoteGitPath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    const inner = trimmed.slice(1, -1);
    const bytes: number[] = [];
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i]!;
      if (ch === "\\" && i + 1 < inner.length) {
        const next = inner[i + 1]!;
        if (/[0-7]/.test(next) && i + 3 < inner.length && /^[0-7]{3}$/.test(inner.slice(i + 1, i + 4))) {
          bytes.push(Number.parseInt(inner.slice(i + 1, i + 4), 8));
          i += 3;
          continue;
        }
        const escMap: Record<string, string> = { n: "\n", r: "\r", t: "\t", '"': '"', "\\": "\\" };
        const mapped = escMap[next] ?? next;
        for (const b of new TextEncoder().encode(mapped)) bytes.push(b);
        i += 1;
        continue;
      }
      for (const b of new TextEncoder().encode(ch)) bytes.push(b);
    }
    try {
      return new TextDecoder("utf-8").decode(new Uint8Array(bytes));
    } catch {
      return inner;
    }
  }
  return trimmed;
}

function stripGitPrefix(raw: string, prefix: "a/" | "b/"): string {
  const unquoted = unquoteGitPath(raw);
  return unquoted.startsWith(prefix) ? unquoted.slice(2) : unquoted;
}

function parseDiffGitHeaderPaths(headerLine: string): { oldPath?: string; newPath?: string } {
  const rest = headerLine.replace(/^diff --git\s+/, "");
  // Quoted paths: "a/..." "b/..." (or one quoted, one unquoted)
  const quotedBoth = /^("(?:[^"\\]|\\.)+")\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (quotedBoth) {
    return {
      oldPath: stripGitPrefix(quotedBoth[1]!, "a/"),
      newPath: stripGitPrefix(quotedBoth[2]!, "b/"),
    };
  }
  const quotedLeft = /^("(?:[^"\\]|\\.)+")\s+(b\/.+)$/.exec(rest);
  if (quotedLeft) {
    return {
      oldPath: stripGitPrefix(quotedLeft[1]!, "a/"),
      newPath: stripGitPrefix(quotedLeft[2]!, "b/"),
    };
  }
  const quotedRight = /^(a\/.+?)\s+("(?:[^"\\]|\\.)+")$/.exec(rest);
  if (quotedRight) {
    return {
      oldPath: stripGitPrefix(quotedRight[1]!, "a/"),
      newPath: stripGitPrefix(quotedRight[2]!, "b/"),
    };
  }

  // Unquoted paths (including spaces / CJK): find ` b/` split where left == right if unmodified name
  if (rest.startsWith("a/")) {
    const body = rest.slice(2);
    const sepToken = " b/";
    let idx = body.indexOf(sepToken);
    while (idx !== -1) {
      const left = body.slice(0, idx);
      const right = body.slice(idx + sepToken.length);
      if (left === right) {
        return { oldPath: left, newPath: right };
      }
      idx = body.indexOf(sepToken, idx + 1);
    }
    // Fallback for unquoted renames: last ` b/` split
    const lastIdx = body.lastIndexOf(sepToken);
    if (lastIdx !== -1) {
      return {
        oldPath: body.slice(0, lastIdx),
        newPath: body.slice(lastIdx + sepToken.length),
      };
    }
  }
  return {};
}

const UNIFIED_DIFF_HUNK_HEADER_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;

function isUnifiedDiffHunkHeader(line: string): boolean {
  return UNIFIED_DIFF_HUNK_HEADER_RE.test(line) || line.startsWith("@@ ");
}

/**
 * Splits a multi-file `git diff` string into per-file patches compatible with `@git-diff-view/react`.
 * Supports `.ets`/`.kts`/`.gradle`/`.m`/`.mm`/`.vue`, spaces/CJK/quoted paths, renames, and binary files (P1-13).
 */
export function splitUnifiedDiffByFile(rawDiff: string): UnifiedDiffFile[] {
  if (!rawDiff.trim()) return [];
  const firstDiffIdx = rawDiff.search(/^diff --git /m);
  if (firstDiffIdx < 0 && /^commit\s+[0-9a-f]{7,40}\b/i.test(rawDiff.trimStart())) {
    return [];
  }
  const effectiveDiff = firstDiffIdx >= 0 ? rawDiff.slice(firstDiffIdx) : rawDiff;
  const chunks = effectiveDiff.split(/(?=^diff --git )/m).filter((c) => c.trim().length > 0);
  const files: UnifiedDiffFile[] = [];

  for (const chunk of chunks) {
    const lines = chunk.split(/\r?\n/);
    const headerPaths = parseDiffGitHeaderPaths(lines[0] ?? "");
    let oldFileName = headerPaths.oldPath;
    let fileName = headerPaths.newPath || headerPaths.oldPath || "unknown";
    let isRenamed = false;
    let isNew = false;
    let isDeleted = false;
    let isBinary = false;

    const hunkStartIdx = lines.findIndex((l) => isUnifiedDiffHunkHeader(l));
    const metaLines = hunkStartIdx >= 0 ? lines.slice(1, hunkStartIdx) : lines.slice(1);

    let plusPath: string | undefined;
    let minusPath: string | undefined;

    for (const line of metaLines) {
      if (line.startsWith("rename from ")) {
        oldFileName = unquoteGitPath(line.slice("rename from ".length));
        isRenamed = true;
      } else if (line.startsWith("rename to ")) {
        fileName = unquoteGitPath(line.slice("rename to ".length));
        isRenamed = true;
      } else if (line.startsWith("new file mode ")) {
        isNew = true;
      } else if (line.startsWith("deleted file mode ")) {
        isDeleted = true;
      } else if (line.startsWith("--- ")) {
        const p = line.slice(4).trim();
        if (p === "/dev/null") isNew = true;
        else minusPath = stripGitPrefix(p, "a/");
      } else if (line.startsWith("+++ ")) {
        const p = line.slice(4).trim();
        if (p === "/dev/null") isDeleted = true;
        else plusPath = stripGitPrefix(p, "b/");
      } else if (/^Binary files .* differ$/.test(line) || line === "GIT binary patch") {
        isBinary = true;
      }
    }

    if (!isRenamed) {
      if (plusPath) {
        fileName = plusPath;
      } else if (minusPath) {
        fileName = minusPath;
      }
      if (minusPath && plusPath && minusPath !== plusPath) {
        oldFileName = minusPath;
        isRenamed = true;
      }
    }

    let additions = 0;
    let deletions = 0;
    const bodyLines = !isBinary && hunkStartIdx >= 0 ? lines.slice(hunkStartIdx) : [];
    for (const line of bodyLines) {
      if (isUnifiedDiffHunkHeader(line)) continue;
      // Inside a hunk (strictly after `---`/`+++` file headers), EVERY line starting with
      // `+` or `-` is a genuine added/deleted content line — including lines whose content
      // begins with `++` (producing `+++...`) or `--` (producing `---...`).
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
    }

    // `@git-diff-view/core` DiffParser requires the `---` / `+++` file headers preceding `@@` hunks.
    const fullPatch = !isBinary && hunkStartIdx >= 0 ? chunk.trimEnd() : "";
    files.push({
      fileName,
      ...(isRenamed && oldFileName && oldFileName !== fileName ? { oldFileName, isRenamed: true } : {}),
      ...(isNew && !isRenamed ? { isNew: true } : {}),
      ...(isDeleted && !isRenamed ? { isDeleted: true } : {}),
      ...(isBinary ? { isBinary: true } : {}),
      fileLang: inferDiffLanguage(fileName),
      additions,
      deletions,
      lineCount: bodyLines.length,
      hunks: fullPatch ? [fullPatch] : [],
    });
  }

  return files;
}

/**
 * Resolves checkpoint diff `fromRef` / `toRef` after fetching the checkpoint list.
 * During silent background refreshes (without a new explicit `initialDiffRange`),
 * preserves the user's currently selected refs as long as they still exist in the
 * refreshed checkpoint list.
 */
export function resolveCheckpointDiffRefs(params: {
  checkpoints: ReadonlyArray<{ refName: string }>;
  silent: boolean;
  currentFromRef: string;
  currentToRef: string;
  initialDiffRange?: { fromRef?: string; toRef?: string } | null;
  initialRangeChanged: boolean;
}): { fromRef: string; toRef: string } {
  const {
    checkpoints,
    silent,
    currentFromRef,
    currentToRef,
    initialDiffRange,
    initialRangeChanged,
  } = params;
  const validFromRefs = new Set<string>(["HEAD", ...checkpoints.map((c) => c.refName)]);
  const validToRefs = new Set<string>([
    "WORKING_TREE",
    "HEAD",
    ...checkpoints.map((c) => c.refName),
  ]);

  const defaultTo = checkpoints[checkpoints.length - 1]?.refName || "WORKING_TREE";
  const defaultFrom =
    checkpoints.length >= 2 ? checkpoints[checkpoints.length - 2]!.refName : "HEAD";

  if (silent && !initialRangeChanged) {
    return {
      fromRef: currentFromRef && validFromRefs.has(currentFromRef) ? currentFromRef : defaultFrom,
      toRef: currentToRef && validToRefs.has(currentToRef) ? currentToRef : defaultTo,
    };
  }

  return {
    fromRef: initialDiffRange?.fromRef || defaultFrom,
    toRef: initialDiffRange?.toRef || defaultTo,
  };
}

