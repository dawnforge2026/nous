import { useEffect, useState } from "react";
import type { ConversationTurn } from "../../lib/chat-stream.js";
import type { SessionSummary, SidechatSummary } from "../../lib/api.js";

export const OPEN_SIDECHAT_EVENT = "nous:open-sidechat";
export const SIDECHAT_WS_EVENT = "nous:sidechat-ws-event";
export const SIDECHAT_STATUS_SUMMARY_EVENT = "nous:sidechat-status-summary";

export interface SidechatCitation {
  id: string;
  text: string;
  turnIndex?: number;
  role?: "user" | "assistant";
}

export interface OpenSidechatEventDetail {
  _eventId?: string;
  parentSessionId?: string | null;
  prompt?: string;
  autoSubmit?: boolean;
  cite?: SidechatCitation;
  newTab?: boolean;
  focusComposer?: boolean;
  toggle?: boolean;
}

const pendingOpenSidechatQueue: Array<{ id: string; at: number; detail: OpenSidechatEventDetail }> = [];
const consumedOpenSidechatIds = new Set<string>();

export function markOpenSidechatConsumed(eventId?: string): boolean {
  if (!eventId) return true;
  if (consumedOpenSidechatIds.has(eventId)) return false;
  consumedOpenSidechatIds.add(eventId);
  if (consumedOpenSidechatIds.size > 200) {
    const oldest = consumedOpenSidechatIds.values().next().value;
    if (oldest) consumedOpenSidechatIds.delete(oldest);
  }
  const idx = pendingOpenSidechatQueue.findIndex((item) => item.id === eventId);
  if (idx >= 0) pendingOpenSidechatQueue.splice(idx, 1);
  return true;
}

export function consumePendingOpenSidechatEvents(
  parentSessionId?: string | null,
): OpenSidechatEventDetail[] {
  const now = Date.now();
  const matched: OpenSidechatEventDetail[] = [];
  for (let i = pendingOpenSidechatQueue.length - 1; i >= 0; i -= 1) {
    const item = pendingOpenSidechatQueue[i]!;
    if (now - item.at > 5_000) {
      pendingOpenSidechatQueue.splice(i, 1);
      continue;
    }
    if (
      !item.detail.parentSessionId ||
      !parentSessionId ||
      item.detail.parentSessionId === parentSessionId
    ) {
      pendingOpenSidechatQueue.splice(i, 1);
      if (markOpenSidechatConsumed(item.id)) {
        matched.unshift(item.detail);
      }
    }
  }
  return matched;
}

export interface SidechatWsEventDetail {
  kind: string;
  sessionId?: string;
  parentSessionId?: string | null;
  action?: string;
}

export interface SidechatStatusSummaryDetail {
  parentSessionId: string;
  openCount: number;
  streamingCount: number;
}

export function dispatchOpenSidechat(detail: OpenSidechatEventDetail = {}): boolean {
  if (typeof window === "undefined") return false;
  const id = detail._eventId ?? `osc_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const enriched: OpenSidechatEventDetail = { ...detail, _eventId: id };
  if (detail.prompt || detail.cite || detail.newTab) {
    pendingOpenSidechatQueue.push({ id, at: Date.now(), detail: enriched });
    if (pendingOpenSidechatQueue.length > 20) pendingOpenSidechatQueue.shift();
  }
  window.dispatchEvent(
    new CustomEvent<OpenSidechatEventDetail>(OPEN_SIDECHAT_EVENT, { detail: enriched }),
  );
  return true;
}

export function dispatchSidechatWsEvent(detail: SidechatWsEventDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<SidechatWsEventDetail>(SIDECHAT_WS_EVENT, { detail }));
}

export function dispatchSidechatStatusSummary(detail: SidechatStatusSummaryDetail): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(
    new CustomEvent<SidechatStatusSummaryDetail>(SIDECHAT_STATUS_SUMMARY_EVENT, { detail }),
  );
}

/**
 * Lightweight hook keeping `RightInspector.tsx` slim while reflecting live Side Chat
 * open tab count and active streaming pulse indicator on the `旁聊` tab.
 */
export function useSidechatTabSummary(sessionId?: string | null): {
  openCount: number;
  streamingCount: number;
} {
  const [summary, setSummary] = useState<{ openCount: number; streamingCount: number }>({
    openCount: 0,
    streamingCount: 0,
  });
  useEffect(() => {
    setSummary({ openCount: 0, streamingCount: 0 });
  }, [sessionId]);
  useEffect(() => {
    if (typeof window === "undefined" || !sessionId) return;
    const onSummary = (ev: Event) => {
      const detail = (ev as CustomEvent<SidechatStatusSummaryDetail>).detail;
      if (!detail || detail.parentSessionId !== sessionId) return;
      setSummary({ openCount: detail.openCount, streamingCount: detail.streamingCount });
    };
    window.addEventListener(SIDECHAT_STATUS_SUMMARY_EVENT, onSummary);
    return () => window.removeEventListener(SIDECHAT_STATUS_SUMMARY_EVENT, onSummary);
  }, [sessionId]);
  return summary;
}

export interface ParsedSidechatSlashCommand {
  matched: true;
  command: "/side" | "/btw";
  question: string;
}

/**
 * Parses `/side <question>` or `/btw <question>` (or bare `/side` / `/btw`) in the main composer.
 */
export function parseSidechatSlashCommand(rawText: string): ParsedSidechatSlashCommand | null {
  const trimmed = rawText.trim();
  const match = /^(\/side|\/btw)(?:\s+([\s\S]*))?$/i.exec(trimmed);
  if (!match) return null;
  const cmd = match[1]!.toLowerCase() as "/side" | "/btw";
  const question = (match[2] ?? "").trim();
  return { matched: true, command: cmd, question };
}

const QUOTED_CONTEXT_OPEN = "<quoted_context>";
const QUOTED_CONTEXT_CLOSE = "</quoted_context>";

/**
 * Prepends stackable text selections to the outgoing sidechat turn payload at send time
 * without ever polluting the composer textarea with raw `> ` markdown.
 */
export function formatCitationsForPrompt(
  citations: readonly SidechatCitation[],
  question: string,
): string {
  const cleanQuestion = question.trim();
  if (!citations.length) return cleanQuestion;
  const blocks = citations.map((c, idx) => {
    const label = citations.length > 1 ? `引用 #${idx + 1}` : "引用片段";
    const body = c.text.trim().slice(0, 2000);
    return `[${label}]\n${body}`;
  });
  const header = `${QUOTED_CONTEXT_OPEN}\n${blocks.join("\n---\n")}\n${QUOTED_CONTEXT_CLOSE}`;
  return cleanQuestion ? `${header}\n\n${cleanQuestion}` : `${header}\n\n请解释或分析上述引用内容。`;
}

/**
 * Extracts visually clean citations + user question from a persisted sidechat user message.
 */
export function splitStoredUserCitations(rawText: string): {
  citations: string[];
  question: string;
} {
  const trimmed = rawText.trim();
  if (!trimmed.startsWith(QUOTED_CONTEXT_OPEN)) {
    return { citations: [], question: trimmed };
  }
  const closeIdx = trimmed.indexOf(QUOTED_CONTEXT_CLOSE);
  if (closeIdx < 0) {
    return { citations: [], question: trimmed };
  }
  const inner = trimmed.slice(QUOTED_CONTEXT_OPEN.length, closeIdx).trim();
  const rest = trimmed.slice(closeIdx + QUOTED_CONTEXT_CLOSE.length).trim();
  const citations = inner
    .split(/\n---\n/)
    .map((part) => part.replace(/^\[引用(?: #\d+|片段)\]\n?/, "").trim())
    .filter(Boolean);
  return { citations, question: rest };
}

export const SIDECHAT_BRING_BACK_MAX_CHARS = 20_000;

/**
 * Extracts a clean, bounded `User: ... / Assistant: ...` Q&A transcript from a sidechat
 * to inject into the main session's composer without auto-sending.
 */
export function formatSidechatBringBackText(
  turns: readonly ConversationTurn[],
  title?: string | null,
  maxChars: number = SIDECHAT_BRING_BACK_MAX_CHARS,
): string {
  const blocks: string[] = [];
  for (const turn of turns) {
    const rawUser = turn.userEvent?.text?.trim() ?? "";
    const { question } = splitStoredUserCitations(rawUser);
    const userText = question || rawUser;
    const assistantText = turn.assistantFinal?.finalText?.trim() ?? "";
    if (!userText && !assistantText) continue;
    const parts: string[] = [];
    if (userText) parts.push(`User: ${userText}`);
    if (assistantText) parts.push(`Assistant: ${assistantText}`);
    blocks.push(parts.join("\n"));
  }
  if (blocks.length === 0) return "";
  const heading = title?.trim() ? `[旁聊带回 · ${title.trim()}]` : "[旁聊带回]";
  const full = `${heading}\n${blocks.join("\n\n")}`;
  if (full.length <= maxChars) return full;
  return `${full.slice(0, Math.max(200, maxChars - 24)).trimEnd()}\n…[已截断至 20,000 字]`;
}

export function deriveSidechatDisplayTitle(
  sidechat: Pick<SidechatSummary, "title" | "firstUserPreview">,
): string {
  const raw = sidechat.title?.trim() || sidechat.firstUserPreview?.trim() || "";
  if (!raw) return "新旁聊";
  const cleaned = raw.replace(/\s+/g, " ").trim();
  return cleaned.length > 60 ? `${cleaned.slice(0, 59)}…` : cleaned;
}

export interface SidechatStarterChip {
  id: string;
  label: string;
  prompt: string;
}

export function buildSidechatStarterChips(
  parentSession: SessionSummary | null,
): SidechatStarterChip[] {
  if (!parentSession || (parentSession.turnCount ?? 0) < 1) {
    return [];
  }
  return [
    {
      id: "summary",
      label: "总结当前进展",
      prompt: "请结合主会话记录，简明总结目前已完成的内容、当前进度与待处理事项。",
    },
    {
      id: "risk",
      label: "审查当前改动风险",
      prompt: "请审视主会话目前涉及的改动或方案，指出潜在边界条件、回归风险或遗漏。",
    },
    {
      id: "explain",
      label: "解释刚才的操作",
      prompt: "请用清晰简洁的方式解释主会话最近一步执行的操作及其原因和影响。",
    },
  ];
}

export function formatRelativeCompactTime(tsMs: number, nowMs: number = Date.now()): string {
  const diffSec = Math.max(0, Math.floor((nowMs - tsMs) / 1000));
  if (diffSec < 60) return "刚刚";
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}小时前`;
  const diffDay = Math.floor(diffHr / 24);
  return `${diffDay}天前`;
}
